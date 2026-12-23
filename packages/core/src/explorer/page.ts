// Functions that run INSIDE the page (serialised by Playwright): they must not use anything outside their own body.

export interface InventoryHint {
  id: string;
  submit: boolean;
  selector?: string;
  testId?: string;
  /** Only when nothing else in the code names the element, and no other action has the same ones. */
  role?: string;
  name?: string;
}

export interface Mark {
  /** Semantic name taken from the code of the app (test id, id, binding). Never visible text. */
  key: string;
  /** Inside the dialog or drawer on top. */
  inside: boolean;
  success?: boolean;
}

export interface FieldSeen {
  tag: string;
  type: string;
  value: string;
  required: boolean;
  checked: boolean;
  testId?: string;
  selector?: string;
  role?: string;
  name?: string;
  pattern?: string;
  min?: string;
  max?: string;
  minLength?: number;
  maxLength?: number;
  options?: { value: string; disabled: boolean; selected: boolean }[];
}

export interface ElementSeen {
  kind: "click" | "submit" | "field";
  tag: string;
  role: string;
  /** Accessible name. Used to find the element, never to identify a state. */
  name: string;
  /** The name was cut: it no longer finds the element. */
  longName?: boolean;
  testId?: string;
  /** From an attribute of the code when there is one. */
  selector: string;
  codeSelector: boolean;
  inventoryId?: string;
  href?: string;
  /** Repeated by data (`ng-repeat`): one representative is enough. */
  repeated: boolean;
  /** Outside the view that the router swaps: header, menu, footer. */
  shell: boolean;
  disabled: boolean;
  /** A tab that is already the selected one. */
  selected: boolean;
  /** Matches one of the excluded selectors. */
  excluded: boolean;
  field?: FieldSeen;
  /** Fields to fill before submitting. */
  fields?: FieldSeen[];
}

export interface Seen {
  href: string;
  blank: boolean;
  /** The view that the router fills is empty, although there is something around it. */
  emptyView: boolean;
  password: boolean;
  title: string;
  /** Dialog or drawer on top. `blocking`: covers the page. */
  overlay?: { kind: "modal" | "drawer"; key?: string; blocking: boolean; title: string };
  tabs: string[];
  alerts: Mark[];
  empties: Mark[];
  links: string[];
  elements: ElementSeen[];
}

export function lookInPage({ hints, exclude }: { hints: InventoryHint[]; exclude: string[] }): Seen {
  const attr = (el: Element, name: string): string | undefined => el.getAttribute(name) ?? el.getAttribute(`data-${name}`) ?? undefined;
  const visible = (el: Element): boolean => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  };
  const all = (selector: string, root: ParentNode = document): Element[] => [...root.querySelectorAll(selector)].filter(visible);
  const matches = (el: Element, selector: string): boolean => {
    try { return el.matches(selector); } catch { return false; }
  };
  const quote = (value: string): string => `"${value.replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ")}"`;
  const text = (el: Element | null | undefined): string => ((el as HTMLElement | null)?.innerText ?? el?.textContent ?? "").replace(/\s+/g, " ").trim();
  // Ids made by a library change with the order of creation.
  const ownId = (el: Element): string | undefined => (el.id && !/\d{2,}|^\d|[{}]|^[:«_]r/i.test(el.id) ? el.id : undefined);
  const testId = (el: Element): string | undefined => el.getAttribute("data-testid") ?? undefined;
  const CODE = ["ui-sref", "ng-click", "ng-submit", "ng-change", "ng-model", "ui-state", "name", "formcontrolname", "routerlink"];
  const binding = (el: Element, names: string[]): { name: string; value: string } | undefined => {
    for (const base of names) for (const name of [base, `data-${base}`]) {
      const value = el.getAttribute(name);
      if (value && !value.includes("{{")) return { name, value };
    }
    return undefined;
  };
  /** A custom element of the app names what it shows; those of the libraries do not. */
  const ownTag = (el: Element): string | undefined => {
    const tag = el.localName;
    return tag.includes("-") && !/^(?:ui|uib|md|ng|mat|cdk)-/.test(tag) ? tag : undefined;
  };
  const keyOf = (el: Element, up = 0): string | undefined => {
    const own = testId(el) ?? ownId(el);
    if (own) return own;
    for (let at: Element | null = el, i = 0; at && i <= up; at = at.parentElement, i++) {
      const code = ownTag(at) ?? binding(at, ["ng-if", "ng-show", "ng-include", "ng-controller"])?.value;
      if (code) return code;
    }
    return undefined;
  };

  // ---- dialogs and drawers
  const DIALOG = '[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"],.modal.in,.modal.show,md-dialog,.ui-dialog';
  const DRAWER = ".offcanvas.show,.drawer.open,md-sidenav:not(._md-closed):not(.md-closed)";
  const outermost = (list: Element[]): Element[] => list.filter((el) => !list.some((other) => other !== el && other.contains(el)));
  const covers = (el: Element): boolean => {
    if (el.getAttribute("aria-modal") === "true" || matches(el, "dialog:modal,.modal,md-dialog") || el.querySelector('[aria-modal="true"]') || all(".modal-backdrop,.md-dialog-backdrop").length) return true;
    for (let at: Element | null = el; at && at !== document.body; at = at.parentElement) {
      const box = at.getBoundingClientRect();
      if (getComputedStyle(at).position === "fixed" && box.width * box.height > (innerWidth * innerHeight) / 2) return true;
    }
    return false;
  };
  const dialog = outermost(all(DIALOG)).at(-1);
  const top = dialog ?? outermost(all(DRAWER)).at(-1);
  const inner = top && ([top, ...top.querySelectorAll(DIALOG)].find((el) => testId(el) ?? ownId(el)) ?? top);
  const overlayKey = inner && keyOf(inner, 3);

  // ---- views of the router
  const VIEWS = "[ui-view],ui-view,[ng-view],ng-view,[data-ui-view],[data-ng-view],router-outlet";
  // Angular puts the page after the outlet, in an element of its own, and not inside it.
  const pageOf = (v: Element): Element => (v.localName === "router-outlet" && v.nextElementSibling?.localName.includes("-") ? v.nextElementSibling : v);
  const views = [...document.querySelectorAll(VIEWS)].map(pageOf);
  const leaves = views.filter((v) => !v.querySelector(VIEWS));
  const filled = (el: Element): boolean => !!text(el) || all("img,svg,canvas,video,input,button,select,textarea,iframe", el).length > 0;
  const fullLeaves = leaves.filter(filled);
  // React leaves no trace of its router: the main region is what changes from one page to another.
  const mains = views.length ? [] : [...document.querySelectorAll("main,[role=main]")];
  const frame = views.length ? leaves : mains.length === 1 ? mains : [];
  const emptyView = leaves.length > 0 && !fullLeaves.length;

  // ---- marks of error, empty list and selected tab
  const mark = (el: Element, i: number): Mark => ({
    key: keyOf(el) ?? `${i + 1}`, inside: !!top?.contains(el), success: /success|info/i.test(el.className?.toString() ?? ""),
  });
  const alerts = all('[role="alert"],.alert-danger,.alert-error').filter((el) => text(el)).map(mark);
  const NONE = /!\s*[\w.$[\]]+\.length\b|\.length\s*={2,3}\s*0\b|\.length\s*<\s*1\b/;
  const empties = [...new Set([
    ...all('[data-testid="empty"],[data-testid^="empty-"],[data-testid$="-empty"],.empty,.empty-state'),
    ...all("[ng-if],[ng-show],[data-ng-if],[data-ng-show]").filter((el) => NONE.test(binding(el, ["ng-if", "ng-show"])?.value ?? "") && text(el)),
  ])].map(mark);
  const isTab = (el: Element): boolean => el.getAttribute("role") === "tab" || !!el.closest(".nav-tabs");
  const isSelected = (el: Element): boolean => el.getAttribute("aria-selected") === "true" || (!el.hasAttribute("aria-selected") && !!el.closest(".nav-tabs .active"));
  const tabElements = all('[role="tab"],.nav-tabs a,.nav-tabs button').filter((el) => !top || top.contains(el));
  const tabs = tabElements.flatMap((el, i) => (isSelected(el) ? [testId(el) ?? ownId(el) ?? attr(el, "aria-controls") ?? binding(el, ["ng-click", "ui-sref"])?.value ?? `${i + 1}`] : []));

  // ---- elements a person can use
  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const type = el.getAttribute("type") ?? "text";
    if (el.localName === "a") return el.hasAttribute("href") ? "link" : "";
    if (el.localName === "button" || (el.localName === "input" && /^(?:submit|button|reset|image)$/.test(type))) return "button";
    if (el.localName === "select") return "combobox";
    if (el.localName === "textarea") return "textbox";
    if (el.localName === "input") return type === "checkbox" || type === "radio" ? type : type === "number" ? "spinbutton" : type === "search" ? "searchbox" : type === "password" ? "" : "textbox";
    return "";
  };
  const labelOf = (el: Element): string | undefined => {
    const label = el.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => text(document.getElementById(id))).join(" ").trim() || el.getAttribute("aria-label");
    if (label) return label.trim();
    if (el instanceof HTMLInputElement && /^(?:submit|button|reset)$/.test(el.type)) return el.value;
    return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? "" : undefined;
  };
  /** The name as the code writes it, without pictures nor icons: the analysis only knows that one. */
  const writtenName = (el: Element): string => labelOf(el) ?? (el.textContent?.replace(/\s+/g, " ").trim() || el.querySelector("img[alt]")?.getAttribute("alt") || "");
  /**
   * What the browser announces, which is how the element is looked for later: pictures and icon fonts count, `text-transform`
   * does not, and a box apart is a word apart. The drawings of an icon font are left out: they are not words.
   */
  const spoken = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (!(node instanceof Element) || ["script", "style", "noscript", "template"].includes(node.localName)) return "";
    const style = getComputedStyle(node);
    if (node.getAttribute("aria-hidden") === "true" || style.display === "none" || style.visibility === "hidden") return "";
    const label = node.getAttribute("aria-label")?.trim();
    const own = label || (node.localName === "img" ? node.getAttribute("alt") ?? node.getAttribute("title") ?? "" : undefined);
    const space = style.display !== "inline" || node.localName === "br" ? " " : "";
    return space + (own ?? inside(node)) + space;
  };
  const generated = (el: Element, place: "::before" | "::after"): string => {
    const style = getComputedStyle(el, place);
    const found = /^"((?:[^"\\]|\\.)*)"/.exec(style.content);
    if (!found || style.display === "none" || style.visibility === "hidden") return "";
    const value = found[1]!.replace(/\\(.)/g, "$1");
    return style.display === "inline" ? value : ` ${value} `;
  };
  const inside = (el: Element): string => {
    if (el.localName === "svg") return [...el.children].find((c) => c.localName === "title")?.textContent ?? "";
    const children = el.localName === "slot" && (el as HTMLSlotElement).assignedNodes().length ? (el as HTMLSlotElement).assignedNodes() : [...(el.shadowRoot ?? el).childNodes];
    return generated(el, "::before") + children.map(spoken).join("") + generated(el, "::after");
  };
  const nameOf = (el: Element): string => {
    const label = labelOf(el);
    if (label !== undefined) return label;
    return inside(el).replace(/[\u200b\u00ad]|[\ue000-\uf8ff]/g, (c) => (c < "\ue000" ? "" : " ")).replace(/\s+/g, " ").trim() || el.getAttribute("title")?.trim() || "";
  };
  const position = (el: Element): string => {
    const parts: string[] = [];
    for (let at: Element | null = el; at && at !== document.body; at = at.parentElement) {
      const same = [...(at.parentElement?.children ?? [])].filter((s) => s.localName === at!.localName);
      parts.unshift(`${at.localName}:nth-of-type(${same.indexOf(at) + 1})`);
    }
    return `body > ${parts.join(" > ")}`;
  };
  const codeSelector = (el: Element): string | undefined => {
    const id = ownId(el);
    if (id) return `#${CSS.escape(id)}`;
    const code = binding(el, CODE);
    const value = el.getAttribute("type") === "radio" ? `[value=${quote(el.getAttribute("value") ?? "")}]` : "";
    return code && `${el.localName}[${code.name}=${quote(code.value)}]${value}`;
  };
  const repeated = (el: Element): boolean => !!el.closest("[ng-repeat],[data-ng-repeat],[ng-repeat-start]");
  const hintFor = (el: Element, submit: boolean): string | undefined =>
    (hints.find((h) => h.submit === submit && ((h.selector && matches(el, h.selector)) || (h.testId && testId(el) === h.testId)))
      ?? hints.find((h) => h.submit === submit && h.role && roleOf(el) === h.role && (nameOf(el) === h.name || writtenName(el) === h.name || text(el) === h.name)))?.id;
  const isExcluded = (el: Element): boolean => exclude.some((s) => { try { return !!el.closest(s); } catch { return false; } });
  const disabled = (el: Element): boolean => matches(el, ":disabled") || el.getAttribute("aria-disabled") === "true" || !!el.closest("fieldset:disabled");

  const describe = (el: Element, kind: ElementSeen["kind"], hint: string | undefined): ElementSeen => {
    const code = codeSelector(el);
    const id = testId(el);
    const name = nameOf(el);
    // `ui-sref` also writes the address on buttons.
    const link = (el.closest("a[href]") ?? el).getAttribute("href");
    return {
      kind, tag: el.localName, role: roleOf(el), name: name.slice(0, 200), ...(name.length > 200 ? { longName: true } : {}), selector: code ?? position(el), codeSelector: !!code,
      repeated: repeated(el), shell: frame.length > 0 && !frame.some((v) => v.contains(el)) && !top?.contains(el), disabled: disabled(el), selected: isTab(el) && isSelected(el), excluded: isExcluded(el),
      ...(id ? { testId: id } : {}), ...(hint ? { inventoryId: hint } : {}), ...(link && !/^(?:#$|javascript:)/i.test(link) ? { href: new URL(link, document.baseURI).href } : {}),
    };
  };
  const field = (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): FieldSeen => {
    const id = testId(el);
    const role = roleOf(el);
    const name = nameOf(el) || text(el.labels?.[0]);
    const input = el instanceof HTMLSelectElement ? undefined : el;
    const number = (n: number | undefined): number | undefined => (n !== undefined && n >= 0 ? n : undefined);
    const [minLength, maxLength] = [number(input?.minLength), number(input?.maxLength)];
    return {
      tag: el.localName, type: el.type, value: el.value, required: el.required || el.getAttribute("aria-required") === "true" || !!attr(el, "ng-required"),
      checked: el instanceof HTMLInputElement && el.checked, selector: codeSelector(el) ?? position(el), role, name,
      ...(id ? { testId: id } : {}), ...(minLength ? { minLength } : {}), ...(maxLength !== undefined ? { maxLength } : {}),
      ...(el instanceof HTMLInputElement ? { ...(el.pattern || attr(el, "ng-pattern") ? { pattern: el.pattern || attr(el, "ng-pattern")! } : {}), ...(el.min ? { min: el.min } : {}), ...(el.max ? { max: el.max } : {}) } : {}),
      ...(el instanceof HTMLSelectElement ? { options: [...el.options].map((o) => ({ value: o.value, disabled: o.disabled, selected: o.selected })) } : {}),
    };
  };

  const scope: ParentNode = top ?? document;
  const FIELDS = "input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]):not([type=file]),select,textarea";
  const elements: ElementSeen[] = [];
  const taken = new Set<Element>();
  for (const form of all("form,[ng-submit],[data-ng-submit]", scope)) {
    const buttons = all('button:not([type]),button[type="submit"],input[type="submit"],input[type="image"]', form);
    const fields = (all(FIELDS, form) as HTMLInputElement[]).filter((el) => !disabled(el) && !el.readOnly);
    const button = buttons[0];
    if (!button && !fields.length) continue;
    for (const el of [...buttons, ...fields]) taken.add(el);
    const hint = hintFor(form, true) ?? (button && hintFor(button, false));
    elements.push({ ...describe(button ?? form, "submit", hint), ...(button ? {} : { tag: "form" }), excluded: isExcluded(button ?? form), disabled: false, fields: fields.filter((el) => !isExcluded(el)).map(field) });
  }
  const CLICKABLE = 'a[href],button,input[type="submit"],input[type="button"],[ng-click],[data-ng-click],[ui-sref],[data-ui-sref],[ui-state],summary,'
    + ["button", "link", "tab", "menuitem", "switch", "option"].map((r) => `[role="${r}"]`).join(",");
  for (const el of all(CLICKABLE, scope)) {
    if (taken.has(el)) continue;
    const link = el as HTMLAnchorElement;
    if (el.localName === "a" && (link.target === "_blank" || el.hasAttribute("download"))) continue;
    elements.push(describe(el, "click", hintFor(el, false)));
  }
  for (const el of all(FIELDS, scope) as HTMLInputElement[]) {
    const hint = hintFor(el, false);
    if (taken.has(el) || el.readOnly || !(binding(el, ["ng-change", "ng-model"]) || el.type === "search" || hint)) continue;
    elements.push({ ...describe(el, "field", hint), field: field(el) });
  }

  const heading = all("h1,h2,[role=heading]", top ?? document)[0];
  return {
    href: location.href, blank: !filled(document.body), emptyView, password: all('input[type="password"]').length > 0,
    title: ((top && nameOfOverlay(top)) || text(heading) || document.title).slice(0, 200),
    ...(top ? { overlay: { kind: dialog ? "modal" as const : "drawer" as const, blocking: covers(top), title: nameOfOverlay(top), ...(overlayKey ? { key: overlayKey } : {}) } } : {}),
    tabs, alerts, empties, elements,
    links: ([...document.querySelectorAll("a[href]")] as HTMLAnchorElement[]).map((a) => a.href),
  };

  function nameOfOverlay(el: Element): string {
    const labelled = matches(el, "[aria-label],[aria-labelledby]") ? el : el.querySelector("[aria-label][role],[aria-labelledby][role]");
    return labelled ? nameOf(labelled).slice(0, 200) : "";
  }
}

/** Whether the form of a submit button accepts the values it has now. */
export function formIsValid(el: Element): boolean {
  const form = el.closest("form,[ng-submit],[data-ng-submit]");
  if (el.matches(":disabled")) return false;
  // AngularJS turns the browser's own validation off (`novalidate`) and marks the form instead.
  return !form?.matches(".ng-invalid") && (!(form instanceof HTMLFormElement) || form.checkValidity());
}

/** Body without what changes between two equal runs: scripts, comments and the marks of the framework. */
export function normalizedDom(): string {
  const SKIP = new Set(["script", "style", "link", "noscript", "template"]);
  const VOID = new Set(["area", "br", "col", "hr", "img", "input", "source", "track", "wbr"]);
  const escape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  // `useId`: numbered by order of creation, and written differently by React 18, 19.0 and 19.1.
  const REACT_ID = /:[rR][0-9a-zA-Z]+:|«[rR][0-9a-zA-Z]+»|_[rR]_[0-9a-zA-Z]+_/g;
  const lines: string[] = [];
  const walk = (node: Node, depth: number): void => {
    const pad = "  ".repeat(depth);
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text) lines.push(pad + escape(text));
      return;
    }
    if (!(node instanceof Element) || SKIP.has(node.localName)) return;
    const attributes = [...node.attributes].flatMap(({ name, value }) => {
      // Angular numbers the styles of each component: the number changes with any change of its template.
      if (name === "nonce" || name === "ng-version" || name === "ng-server-context" || name === "ngh" || /^_ng(?:content|host)-|^ng-reflect-/.test(name)) return [];
      // Marks that React writes or not depending on its version.
      if (/^data-react(?:root|id|-checksum)$/.test(name)) return [];
      const plain = value.replace(REACT_ID, "react-id");
      const clean = name === "class" ? value.split(/\s+/).filter((c) => c && !/^ng-/.test(c)).sort().join(" ") : plain;
      return name === "class" && !clean ? [] : [` ${name}="${escape(clean)}"`];
    }).sort();
    lines.push(`${pad}<${node.localName}${attributes.join("")}>`);
    for (const child of node.childNodes) walk(child, depth + 1);
    if (!VOID.has(node.localName)) lines.push(`${pad}</${node.localName}>`);
  };
  walk(document.body, 0);
  return `${lines.join("\n")}\n`;
}

/** From the first moment, so that whoever waits for the end of a transition gets it at once. */
export function freezeAnimations(): void {
  const add = (): void => {
    if (document.getElementById("__chipchop_style")) return;
    const style = document.createElement("style");
    style.id = "__chipchop_style";
    style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}";
    (document.head ?? document.documentElement).appendChild(style);
  };
  if (document.documentElement) add();
  document.addEventListener("DOMContentLoaded", add);
}
