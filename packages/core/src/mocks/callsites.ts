import { contentHash, type AppInventory, type FragmentRef, type ServiceCall, type SourceTree } from "../contracts/index.js";
import { matchUrl } from "../urlMatch.js";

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
 * Calls that share their only reference with a different call are left out: the reference does not tell them apart.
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
      if (!/[A-Za-z0-9]/.test(call.urlPattern)) continue; // `*`: the URL is not known at all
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
  return [...sites.values()].flatMap((same) => (same.every((s) => s.method === same[0]!.method && s.urlPattern === same[0]!.urlPattern) ? [same[0]!] : []));
}

/** The call that explains a request. A literal path is preferred over one with parameters or wildcards. */
export function siteOf(sites: readonly CallSite[], method: string, url: string): CallSite | undefined {
  const loose = (s: CallSite): number => (s.urlPattern.match(/\*|:[A-Za-z_]/g) ?? []).length + (s.urlPattern.includes("*") ? 100 : 0);
  return sites
    .filter((s) => (s.method === "ANY" || method === "ANY" || s.method === method) && matchUrl(s.urlPattern, url))
    .sort((a, b) => loose(a) - loose(b))[0];
}
