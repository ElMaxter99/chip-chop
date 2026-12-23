import { contentHash, type AppInventory, type FragmentRef, type ServiceCall, type SourceTree } from "../contracts/index.js";
import { matchUrl } from "../urlMatch.js";
import { endpointPattern } from "./missing.js";

/** Where the code makes a call and who reads its answer. */
export interface CallSite {
  method: ServiceCall["method"];
  urlPattern: string;
  /** First the call itself, then the files of the components that use the service. */
  fragments: FragmentRef[];
}

const MAX_READERS = 4;
/** Larger files would fill the context of a resolver (W6) by themselves. */
const MAX_READER_CHARS = 10_000;

/**
 * Source fragments of every call of an inventory, with real hashes, so that a missing fixture points at code.
 * Calls that share their only reference with a different call go without fragments: the reference does not tell them
 * apart. They stay in the list so that `/articles/feed` is not taken for a value of `/articles/:slug`.
 */
export async function callSites(inventory: AppInventory, tree: Pick<SourceTree, "read" | "hash">): Promise<CallSite[]> {
  const evidence = new Map(inventory.evidence.map((e) => [e.id, e]));
  const components = new Map(inventory.components.map((c) => [c.id, c]));
  const files = new Map<string, Promise<string | undefined>>();
  const read = (file: string): Promise<string | undefined> => {
    if (!files.has(file)) files.set(file, tree.read(file).catch(() => undefined));
    return files.get(file)!;
  };

  const sites = new Map<string, CallSite[]>();
  for (const service of inventory.services) {
    const readers: FragmentRef[] = [];
    const using = inventory.relations.filter((r) => r.kind === "component-uses-service" && r.to === service.id).map((r) => components.get(r.from));
    for (const file of new Set(using.flatMap((c) => [c?.file, c?.templateFile]))) {
      if (!file || readers.length === MAX_READERS) continue;
      const text = await read(file);
      if (text !== undefined && text.length <= MAX_READER_CHARS) readers.push({ file, hash: await tree.hash(file) });
    }
    for (const call of service.calls) {
      // One reference for several requests would merge questions that need different fixtures.
      if (call.method === "ANY" || call.urlPattern.includes("*")) continue;
      const source = call.evidence.map((id) => evidence.get(id)).find((e) => e?.file && e.range);
      const text = source && (await read(source.file!));
      if (!source || text === undefined) continue;
      const { startLine, endLine = startLine } = source.range!;
      const part = text.split(/\r?\n/).slice(startLine - 1, endLine).join("\n");
      const own: FragmentRef = { file: source.file!, range: { startLine, endLine }, hash: contentHash(part) };
      const key = `${own.file}:${startLine}-${endLine}`;
      sites.set(key, [...(sites.get(key) ?? []), { method: call.method, urlPattern: call.urlPattern, fragments: [own, ...readers] }]);
    }
  }
  return [...sites.values()].flatMap((same) => (same.every((s) => s.method === same[0]!.method && s.urlPattern === same[0]!.urlPattern) ? [same[0]!] : same.map((s) => ({ ...s, fragments: [] }))));
}

/** Splits an absolute URL or pattern; a relative one belongs to the app's origin (`""`). */
function parts(url: string): { origin: string; endpoint: string } {
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/]+/i.exec(url)?.[0] ?? "";
  return { origin, endpoint: endpointPattern(url.slice(origin.length).replace(/[?#].*$/, "").replace(/(.)\/$/, "$1") || "/") };
}

export const endpointOf = (urlPattern: string): string => parts(urlPattern).endpoint;

/**
 * The call that explains a request, or a known call given by its pattern. `url` is relative when it is the app's.
 * The inventory may also write the app's own origin in full: `appOrigin` makes both forms equal.
 * Calls of the same endpoint always give the same site, so the engine and `reconcileFixtures` ask one question.
 */
export function siteOf(sites: readonly CallSite[], method: string, url: string, appOrigin?: string): CallSite | undefined {
  const site = closestSite(sites, method, url, appOrigin);
  return site?.fragments.length ? site : undefined;
}

function closestSite(sites: readonly CallSite[], method: string, url: string, appOrigin?: string): CallSite | undefined {
  const { origin, endpoint } = parts(url);
  const own = (value: string): string => (value === appOrigin ? "" : value);
  const candidates = sites.filter((s) => s.method === method && own(parts(s.urlPattern).origin) === own(origin));
  const sameAs = (wanted: string): CallSite | undefined => {
    const same = candidates.filter((s) => parts(s.urlPattern).endpoint === wanted);
    return same.find((s) => s.fragments.length) ?? same[0];
  };
  const same = sameAs(endpoint);
  if (same) return same;
  // A parameter that does not look like an id (`/tags/:slug`). The fewest parameters win.
  const params = (s: CallSite): number => s.urlPattern.split("/:").length;
  const matched = candidates.filter((s) => matchUrl(s.urlPattern, url)).sort((a, b) => params(a) - params(b))[0];
  return matched && sameAs(parts(matched.urlPattern).endpoint);
}
