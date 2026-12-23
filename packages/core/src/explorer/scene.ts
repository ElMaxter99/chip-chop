import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request } from "playwright";
import { angularJsStableInPage } from "../angularjs.js";
import type { CanonicalAction, ExplorationInput, HttpMethod, InterceptedRequest, LocatorHint, MockEvent, ResourceType, ViewportSpec } from "../contracts/index.js";
import { ISOLATED_BROWSER_ARGS } from "../mocks/index.js";
import type { SceneMemory } from "./classify.js";
import { formIsValid, freezeAnimations, lookInPage, type InventoryHint, type Seen } from "./page.js";
import { urlFor } from "./routes.js";

export interface SceneTimeouts {
  /** Finding and using an element. */
  actionMs: number;
  /** Requests and changes of the page after an action. */
  settleMs: number;
  /** Any single operation. Past it, the page is considered hung and its browser is thrown away. */
  hangMs: number;
}

const REVEAL_MS = 400;
export const DEFAULT_TIMEOUTS: SceneTimeouts = { actionMs: 5_000, settleMs: 10_000, hangMs: 30_000 };

/** The page does not answer, for instance because of an endless loop. */
export class PageHungError extends Error {
  constructor() { super("la página dejó de responder"); }
}

/**
 * Two equal views must give equal bytes. After a click, Chromium may repaint only the part that changed, and the edges it keeps from
 * the previous view can differ by one level depending on the timing. With LCD text those pixels are also coloured.
 */
const BROWSER_ARGS = [...ISOLATED_BROWSER_ARGS, "--disable-lcd-text", "--disable-partial-raster"];

/** One browser at a time. A page that hangs takes its browser with it and the next scene starts another one. */
export class BrowserPool {
  private browser: Browser | undefined;
  private closed = false;

  async get(): Promise<Browser> {
    if (this.closed) throw new Error("browser pool closed");
    if (!this.browser?.isConnected()) {
      const browser = await chromium.launch({ args: BROWSER_ARGS });
      if (this.closed) {
        await browser.close();
        throw new Error("browser pool closed");
      }
      this.browser = browser;
    }
    return this.browser;
  }

  async discard(): Promise<void> {
    const old = this.browser;
    this.browser = undefined;
    await old?.close().catch(() => {});
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.discard();
  }
}

export interface StepReport {
  /** Requests decided by the simulated backend during the step. */
  events: MockEvent[];
  /** The same requests as the browser made them, with their body. */
  sent: InterceptedRequest[];
  /** First failing status that an API call got. */
  failedStatus?: number;
  /** `pending`: there were requests without an answer. `restless`: the page never stops changing by itself. */
  settled: "yes" | "pending" | "restless";
  errors: string[];
  /** Exceptions that nobody caught: part of the page may be missing. */
  crashes: string[];
  dialogs: string[];
  popups: number;
}

const RESOURCE_TYPES = new Set<string>(["document", "xhr", "fetch", "script", "stylesheet", "image", "font", "media", "websocket", "eventsource"]);
/** The browser repeats in the console what `requests.json` already tells, with ports and at any moment. */
const NETWORK_NOISE = /^Failed to load resource|^WebSocket connection to |net::ERR_/;

/** The browser reports it as an error, and nothing stops working. */
const HARMLESS = /^ResizeObserver loop/;
/** Drawings of icon fonts, which count as text for the browser. */
const ICONS = "\\ue000-\\uf8ff";

/** Exact, but for the icons that `nameOf` leaves out. */
const named = (name: string): RegExp =>
  new RegExp(`^[\\s${ICONS}]*${name.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join(`[\\s${ICONS}]+`)}[\\s${ICONS}]*$`);

/** A clean browser context with the simulated backend in its initial state, and one page. */
export class Scene {
  readonly memory: SceneMemory = { failures: new Map(), baseEmpties: [] };
  /** Whether the last action changed what the page contains. */
  changed = false;
  /** API calls and errors since the current page was opened. */
  apiLog: MockEvent[] = [];
  errorLog: string[] = [];
  private content = "";
  private readonly inflight = new Set<Request>();
  private lastAnswer = 0;
  private sent: InterceptedRequest[] = [];
  private failed: number | undefined;
  private errors: string[] = [];
  private crashes: string[] = [];
  private dialogs: string[] = [];
  private popups = 0;
  private acceptDialogs = false;

  private constructor(
    private readonly input: ExplorationInput, private readonly pool: BrowserPool, private readonly times: SceneTimeouts,
    private readonly context: BrowserContext, readonly page: Page, private readonly detach: () => Promise<void>,
  ) {}

  static async open(input: ExplorationInput, pool: BrowserPool, viewport: ViewportSpec, times: SceneTimeouts): Promise<Scene> {
    await input.mocks.reset();
    const browser = await pool.get();
    const { fixtures } = input;
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.deviceScaleFactor, locale: fixtures.locale,
      timezoneId: fixtures.clock.timezone, reducedMotion: "reduce", colorScheme: "light", serviceWorkers: "block", acceptDownloads: false,
    });
    try {
      const detach = await input.mocks.attach(context);
      await context.addInitScript(freezeAnimations);
      const page = await context.newPage();
      page.setDefaultTimeout(times.actionMs);
      const scene = new Scene(input, pool, times, context, page, detach);
      scene.listen();
      return scene;
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  }

  private listen(): void {
    const { page, context } = this;
    context.on("page", (popup) => {
      if (popup === page) return;
      this.popups++;
      void popup.close().catch(() => {});
    });
    page.on("request", (request) => {
      const type = request.resourceType();
      // These stay open for as long as the page lives.
      if (type !== "websocket" && type !== "eventsource") this.inflight.add(request);
      const body = request.postData();
      this.sent.push({
        method: request.method().toUpperCase() as HttpMethod, url: request.url(), headers: request.headers(),
        resourceType: (RESOURCE_TYPES.has(type) ? type : "other") as ResourceType, ...(body === null ? {} : { body }),
      });
    });
    const answered = (request: Request): void => {
      if (this.inflight.delete(request)) this.lastAnswer = performance.now();
    };
    page.on("requestfinished", answered);
    page.on("requestfailed", answered);
    page.on("response", (response) => {
      const type = response.request().resourceType();
      if (response.status() >= 400 && (type === "xhr" || type === "fetch" || type === "document")) this.failed ??= response.status();
    });
    page.on("console", (message) => {
      if (message.type() === "error" && !NETWORK_NOISE.test(message.text())) this.errors.push(message.text());
    });
    page.on("pageerror", (error) => {
      this.errors.push(error.message);
      if (!HARMLESS.test(error.message)) this.crashes.push(error.message);
    });
    page.on("dialog", (dialog) => {
      this.dialogs.push(dialog.type());
      const accept = this.acceptDialogs || dialog.type() === "beforeunload" || dialog.type() === "alert";
      void (accept ? dialog.accept() : dialog.dismiss()).catch(() => {});
    });
  }

  /** Performs one action and waits for its consequences. Throws if it cannot be done. */
  async act(action: CanonicalAction, options: { confirm?: boolean } = {}): Promise<StepReport> {
    const from = this.input.mocks.events().length;
    this.sent = [];
    this.failed = undefined;
    this.errors = [];
    this.crashes = [];
    this.dialogs = [];
    this.popups = 0;
    this.acceptDialogs = options.confirm ?? false;
    try {
      await this.guard(this.perform(action));
    } catch (error) {
      // A handler that never ends looks like an element that does not answer.
      if (/Timeout/.test((error as Error).message)) await this.guard(this.page.evaluate(() => 1), Math.min(3_000, this.times.hangMs));
      throw error;
    }
    const before = this.content;
    const settled = await this.guard(this.settle());
    this.changed = this.content !== before;
    return {
      events: this.input.mocks.events().slice(from), sent: this.sent, settled, errors: this.errors, crashes: this.crashes, dialogs: this.dialogs, popups: this.popups,
      ...(this.failed === undefined ? {} : { failedStatus: this.failed }),
    };
  }

  remember(report: StepReport, newPage: boolean): void {
    // A picture or a live channel is not a call that the view depends on, and it is not always blocked at the same moment.
    const calls = new Set(report.sent.filter((r) => r.resourceType === "xhr" || r.resourceType === "fetch").map((r) => `${r.method} ${r.url}`));
    const api = report.events.filter((e) => calls.has(`${e.method} ${e.url}`));
    this.apiLog = newPage ? api : [...this.apiLog, ...api];
    this.errorLog = newPage ? report.errors : [...this.errorLog, ...report.errors];
  }

  private async perform(action: CanonicalAction): Promise<void> {
    const { page } = this;
    if (action.kind === "goto") {
      const response = await page.goto(urlFor(action.value ?? "/", this.input.runtime.baseUrl!, this.input.inventory.routePrefix), { timeout: this.times.hangMs });
      if (response && response.status() >= 400) throw new Error(`la página respondió con HTTP ${response.status()}`);
      return;
    }
    if (action.kind === "press" && !action.locator) return page.keyboard.press(action.value ?? "Enter");
    const target = await this.find(action.locator);
    switch (action.kind) {
      case "click": await target.click(); break;
      case "fill": await target.fill(action.value ?? ""); break;
      case "select": await this.select(target, action.value ?? ""); break;
      case "press": await target.press(action.value ?? "Enter"); break;
      case "submit": await target.evaluate((el) => (el.closest("form") ?? (el as HTMLFormElement)).requestSubmit()); break;
    }
    // A control of the next view may end up under the pointer and be painted as hovered at some later moment.
    await page.mouse.move(0, 0);
  }

  /** By value; a person may have recorded the visible option instead. */
  private async select(target: Locator, value: string): Promise<void> {
    const byValue = await target.evaluate((el, v) => el instanceof HTMLSelectElement && [...el.options].some((o) => o.value === v), value);
    await target.selectOption(byValue ? { value } : { label: value });
  }

  /** testId, role + name, selector, text: the first one that shows an element. In a dialog, the one inside it. */
  private async find(hint: LocatorHint | undefined): Promise<Locator> {
    const { page } = this;
    const options: Locator[] = [];
    if (hint?.testId) options.push(page.getByTestId(hint.testId));
    if (hint?.role) options.push(page.getByRole(hint.role as Parameters<Page["getByRole"]>[0], hint.name ? { name: named(hint.name) } : {}));
    if (hint?.selector) options.push(page.locator(hint.selector));
    if (hint?.text) options.push(page.getByText(hint.text, { exact: true }));
    if (!options.length) throw new Error("la acción no dice sobre qué elemento actúa");
    const dialog = page.locator('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"],.modal.in,.modal.show,md-dialog').filter({ visible: true }).last();
    const inDialog = (await dialog.count()) > 0;
    for (const option of options) {
      const shown = option.filter({ visible: true });
      if (inDialog) {
        const inside = shown.and(dialog.locator("*"));
        if (await inside.count()) return inside.first();
      }
      if (await shown.count()) return shown.first();
    }
    throw new Error(`no se encuentra el elemento ${JSON.stringify(hint)}`);
  }

  /** Twice in a row: no request without answer, AngularJS stable and the same content. */
  private async settle(): Promise<StepReport["settled"]> {
    let last: string | undefined;
    let waited = 0;
    for (;;) {
      const started = performance.now();
      // The page may be leaving for another document: it is asked again.
      const stable = await this.page.evaluate(angularJsStableInPage, 2_000).catch(() => "leaving" as const);
      const content = await this.page.evaluate(() => document.body?.innerHTML ?? "").catch(() => "");
      const idle = this.inflight.size === 0 && stable !== "leaving";
      // A `$timeout` that repeats itself is never stable: equal content is enough then.
      // React keeps the "loading" of a `<Suspense>` for up to 300 ms, even when what it waited for is already there.
      const early = stable === "no-angularjs" && performance.now() - this.lastAnswer < REVEAL_MS;
      const quiet = idle && content === last && !early;
      last = idle ? content : undefined;
      // `ng-dirty`, `ng-touched` and the like are the framework's notes, not content.
      this.content = content.replace(/\bng-(?:(?:un)?touched|dirty|pristine|(?:in)?valid[\w-]*|(?:not-)?empty|scope|binding)\b|\s+/g, "");
      if (quiet) return "yes";
      // AngularJS says when it has finished; any other page can only be watched for longer.
      await new Promise((done) => { setTimeout(done, stable === "no-angularjs" ? 200 : 50); });
      waited += performance.now() - started;
      if (waited > this.times.settleMs) return idle ? "restless" : "pending";
    }
  }

  look(hints: InventoryHint[], exclude: string[]): Promise<Seen> {
    return this.guard(this.page.evaluate(lookInPage, { hints, exclude }));
  }

  async acceptsForm(action: CanonicalAction): Promise<boolean> {
    return this.guard((async () => (await this.find(action.locator)).evaluate(formIsValid))());
  }

  /** `page.evaluate` has no timeout of its own, so a page in an endless loop would stop the whole run. */
  async guard<T>(work: Promise<T>, ms = this.times.hangMs): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<"hung">((done) => { timer = setTimeout(done, ms, "hung"); });
    try {
      const result = await Promise.race([work.then((value) => ({ value })), hung]);
      if (result !== "hung") return result.value;
    } finally {
      clearTimeout(timer);
    }
    work.catch(() => {});
    await this.pool.discard();
    throw new PageHungError();
  }

  async close(): Promise<void> {
    await this.detach().catch(() => {});
    await Promise.race([this.context.close().catch(() => {}), new Promise((done) => { setTimeout(done, 5_000).unref(); })]);
  }
}
