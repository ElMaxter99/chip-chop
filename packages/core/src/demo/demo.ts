import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { ensureChromium } from "../browser.js";
import type { FixtureSet, NetworkPolicy, RuntimeSessionInfo, Unknown, ViewportSpec } from "../contracts/index.js";
import { ISOLATED_BROWSER_ARGS, StatefulMockEngine, demoNetworkPolicy, type MissingContext, type StatefulMockSession } from "../mocks/index.js";

export interface DemoOptions {
  /** A `ready` runtime session (W2). The demo does not stop it. */
  runtime: RuntimeSessionInfo;
  fixtures: FixtureSet;
  /**
   * Default: `demoNetworkPolicy()`, which lets no XHR through. Apps that load templates with XHR (AngularJS)
   * need `demoNetworkPolicy({ staticFiles: await session.staticFiles() })`.
   */
  policy?: NetworkPolicy;
  /** What `missing()` cannot know by itself: the code of the calls and which ones are not essential. */
  missing?: MissingContext;
  /** Path opened first and after each reset, e.g. `/#!/contacts`. */
  startPath?: string;
  viewport?: Pick<ViewportSpec, "width" | "height" | "deviceScaleFactor">;
  /** Visible window for a person. Default false. */
  headed?: boolean;
}

interface Scene {
  context: BrowserContext;
  page: Page;
  mocks: StatefulMockSession;
  fixtures: FixtureSet;
}

/** The original app in an isolated browser with a simulated backend. The app's own code handles every event. */
export class DemoSession {
  private count = 1;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private readonly browser: Browser, private readonly options: DemoOptions, private scene: Scene) {}

  static async open(options: DemoOptions): Promise<DemoSession> {
    const { lifecycle, baseUrl } = options.runtime;
    if (lifecycle !== "ready" || !baseUrl) throw new Error(`the runtime session is not ready (${lifecycle})`);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname)) throw new Error("the demo only opens apps served on this computer");
    // Ctrl+C is how a person ends a demo: the caller handles it and closes us, Playwright must not exit first.
    await ensureChromium();
    const browser = await chromium.launch({ headless: !options.headed, handleSIGINT: false, handleSIGTERM: false, args: ISOLATED_BROWSER_ARGS });
    try {
      return new DemoSession(browser, options, await openScene(browser, options, options.fixtures, options.startPath, 1));
    } catch (error) {
      await browser.close();
      throw error;
    }
  }

  /** Current page. It changes after `reset`. */
  get page(): Page {
    return this.scene.page;
  }

  get mocks(): StatefulMockSession {
    return this.scene.mocks;
  }

  get fixtures(): FixtureSet {
    return this.scene.fixtures;
  }

  /** Requests blocked for lack of a fixture. To solve one: `reset({ fixtures: withHandler(demo.fixtures, handler) })`. */
  missing(): Unknown[] {
    return this.scene.mocks.unknowns();
  }

  /**
   * Starts again from the seed: data, sequences, cookies, storage and page. With `fixtures` it also changes
   * scenario. If the new scene cannot open, the current one stays.
   */
  reset(change: { fixtures?: FixtureSet; path?: string } = {}): Promise<void> {
    const run = this.queue.then(async () => {
      const old = this.scene;
      this.scene = await openScene(this.browser, this.options, change.fixtures ?? old.fixtures, change.path ?? this.options.startPath, ++this.count);
      await closeScene(old);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async close(): Promise<void> {
    await this.queue;
    await this.scene.mocks.close();
    await this.browser.close();
  }
}

export const openDemo = (options: DemoOptions): Promise<DemoSession> => DemoSession.open(options);

async function openScene(browser: Browser, options: DemoOptions, fixtures: FixtureSet, path = "/", count: number): Promise<Scene> {
  const baseUrl = options.runtime.baseUrl!;
  const mocks = await new StatefulMockEngine(options.missing).openSession({
    fixtures, sessionId: `${options.runtime.id}-demo-${count}`, policy: options.policy ?? demoNetworkPolicy(), appOrigin: new URL(baseUrl).origin,
  });
  const { width, height, deviceScaleFactor } = options.viewport ?? { width: 1280, height: 800, deviceScaleFactor: 1 };
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor, locale: fixtures.locale, timezoneId: fixtures.clock.timezone, serviceWorkers: "block",
  });
  try {
    await mocks.attach(context);
    const page = await context.newPage();
    // `path` hangs from the app, which may be served in a folder.
    await page.goto(new URL(path.replace(/^\//, ""), `${baseUrl.replace(/\/$/, "")}/`).href);
    return { context, page, mocks, fixtures };
  } catch (error) {
    await closeScene({ context, mocks });
    throw error;
  }
}

async function closeScene({ context, mocks }: Pick<Scene, "context" | "mocks">): Promise<void> {
  await mocks.close();
  await context.close();
}
