import { setTimeout as sleep } from "node:timers/promises";
import type { APIResponse, BrowserContext, Request, Route, WebSocketRoute } from "playwright";
import type { FixtureSet, HttpMethod, InterceptedRequest, MockDecision, MockResponse, ResourceType } from "../contracts/index.js";

export interface AttachHost {
  fixtures: FixtureSet;
  appOrigin: string;
  handle(request: InterceptedRequest): Promise<MockDecision>;
  closed: AbortSignal;
}

const RESOURCE_TYPES = new Set<ResourceType>(["document", "xhr", "fetch", "script", "stylesheet", "image", "font", "media", "websocket", "eventsource"]);
const MAX_REDIRECTS = 10;
/** Contexts whose pages all opened behind the barriers. */
const protectedContexts = new WeakSet<BrowserContext>();

export async function attachToContext(context: BrowserContext, host: AttachHost): Promise<() => Promise<void>> {
  const detached = new AbortController();
  const closed = AbortSignal.any([host.closed, detached.signal]);
  const live: AttachHost = {
    ...host,
    closed,
    handle: (request) => (closed.aborted ? Promise.reject(new Error("mock session detached")) : host.handle(request)),
  };
  let seedUrl: string | undefined;

  const onRoute = async (route: Route, request: Request): Promise<void> => {
    try {
      if (request.url() === seedUrl) return await route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
      if (/^(?:data|blob|about):/.test(request.url())) return await route.continue();
      await respond(route, toIntercepted(request), live);
    } catch {
      // Page gone, session closed or static server down. Whatever it was, the request must not go out.
      await route.abort("failed").catch(() => {});
    }
  };
  const onSocket = async (socket: WebSocketRoute): Promise<void> => {
    await live.handle({ method: "GET", url: socket.url(), headers: {}, resourceType: "websocket" }).catch(() => {});
    await socket.close({ code: 1008, reason: "blocked by chip-chop" }).catch(() => {});
  };

  // The barriers are never removed: without a session they block everything, so a context that stays open
  // has no network. Attaching another session to it works, because the newest route answers first.
  const detach = async (): Promise<void> => detached.abort();
  try {
    // Playwright replaces WebSocket when a page loads: in one that is already open, sockets would be real.
    if (!protectedContexts.has(context) && context.pages().length) throw new Error("attach the mock session before opening pages in the context");
    await context.route("**/*", onRoute);
    await context.routeWebSocket(/.*/, onSocket);
    protectedContexts.add(context);
    await context.clock.setFixedTime(new Date(host.fixtures.clock.fixedTime));
    await context.addInitScript(seedRandom, host.fixtures.seed);
    await seedSession(context, host, (url) => { seedUrl = url; });
  } catch (error) {
    await detach();
    if (!protectedContexts.has(context)) await context.close().catch(() => {}); // a barrier is missing: do not leave it usable
    throw error;
  }
  return detach;
}

function toIntercepted(request: Request): InterceptedRequest {
  const type = request.resourceType();
  const body = request.postData();
  return {
    method: request.method().toUpperCase() as HttpMethod,
    url: request.url(),
    headers: request.headers(),
    ...(body === null ? {} : { body }),
    resourceType: type === "texttrack" ? "media" : RESOURCE_TYPES.has(type as ResourceType) ? (type as ResourceType) : "other",
  };
}

/**
 * Playwright does not intercept the hops of a redirect, so the browser never sees one: each hop comes
 * back through `handle`, and a redirect to a forbidden origin is blocked like any other request.
 */
async function respond(route: Route, req: InterceptedRequest, host: AttachHost, hops = 0): Promise<void> {
  const decision = await host.handle(req);
  if (decision.kind === "blocked") return route.abort("blockedbyclient");

  let status: number;
  let headers: Record<string, string>;
  let fetched: APIResponse | undefined;
  if (decision.kind === "fulfill") {
    if (decision.response.delayMs) await sleep(decision.response.delayMs, undefined, { signal: host.closed });
    ({ status } = decision.response);
    headers = lowerCase(decision.response.headers);
  } else {
    // After a redirect the browser's request may be a POST with a body; what the policy allowed is `req`.
    const rewritten = req.method !== route.request().method();
    fetched = await route.fetch({
      url: req.url, maxRedirects: 0,
      ...(rewritten ? { method: req.method, headers: withoutBody(req.headers), postData: "" } : {}),
    });
    status = fetched.status();
    headers = fetched.headers();
  }

  if ([301, 302, 303, 307, 308].includes(status) && headers.location) {
    if (hops >= MAX_REDIRECTS) return route.abort("failed");
    const target = new URL(headers.location, req.url).href;
    if (req.resourceType === "document") return redirectPage(route, target, headers["set-cookie"]);
    if (status >= 307) return respond(route, { ...req, url: target }, host, hops + 1);
    const { body: _dropped, ...rest } = req;
    return respond(route, { ...rest, url: target, method: req.method === "HEAD" ? "HEAD" : "GET" }, host, hops + 1);
  }
  if (fetched) return route.fulfill({ response: fetched });
  await route.fulfill({ status, ...payload((decision as Extract<MockDecision, { kind: "fulfill" }>).response, headers) });
}

/** A page that navigates by itself: a new navigation, unlike a redirect, is intercepted. */
function redirectPage(route: Route, target: string, cookie: string | undefined): Promise<void> {
  const url = JSON.stringify(target).replace(/</g, "\\u003c");
  return route.fulfill({
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", ...(cookie ? { "set-cookie": cookie } : {}) },
    body: `<!doctype html><script>location.replace(${url} + (${url}.includes("#") ? "" : location.hash))</script>`,
  });
}

function payload(response: MockResponse, headers: Record<string, string>): { headers: Record<string, string>; body?: string } {
  if (response.json !== undefined) return { headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(response.json) };
  if (response.text !== undefined) return { headers: { "content-type": "text/plain; charset=utf-8", ...headers }, body: response.text };
  return { headers };
}

const withoutBody = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(?:content-|transfer-encoding$)/i.test(name)));

const lowerCase = (headers: Record<string, string> = {}): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));

/**
 * Fictitious login. Cookies and localStorage are written once, before the app opens, so a logout or a
 * `localStorage.clear()` made by the app lasts. sessionStorage belongs to each tab: it is written when the tab opens.
 */
async function seedSession(context: BrowserContext, { fixtures, appOrigin }: AttachHost, allow: (url: string | undefined) => void): Promise<void> {
  const storage = fixtures.session.kind === "fictitious-user" ? fixtures.session.storage : undefined;
  if (storage?.cookies?.length) {
    const { hostname, protocol } = new URL(appOrigin);
    await context.addCookies(storage.cookies.map((c) => ({ name: c.name, value: c.value, domain: hostname, path: c.path ?? "/", secure: protocol === "https:" })));
  }
  if (Object.keys(storage?.localStorage ?? {}).length) {
    const url = `${appOrigin}/__chipchop-session`;
    allow(url);
    const page = await context.newPage();
    try {
      await page.goto(url);
      await page.evaluate((items) => { for (const [k, v] of Object.entries(items)) localStorage.setItem(k, v); }, storage!.localStorage!);
    } finally {
      await page.close();
      allow(undefined);
    }
  }
  if (Object.keys(storage?.sessionStorage ?? {}).length) {
    await context.addInitScript(({ items, origin }) => {
      // window.name lives as long as the tab and survives sessionStorage.clear().
      if (location.origin !== origin || window !== window.top || window.name) return;
      window.name = "chipchop";
      for (const [k, v] of Object.entries(items)) sessionStorage.setItem(k, v);
    }, { items: storage!.sessionStorage!, origin: appOrigin });
  }
}

/** Same generator as the legacy capture (mulberry32). */
function seedRandom(seed: number): void {
  let s = seed >>> 0;
  Math.random = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
