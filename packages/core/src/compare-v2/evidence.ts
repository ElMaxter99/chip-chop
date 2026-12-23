import type { ArtifactPath, ComparisonOptions, RevisionSnapshot } from "../contracts/index.js";
import { isUniformPng } from "../imagediff.js";

export type Reader = ComparisonOptions["readArtifact"];

/** Each capture is served from its own local port; that is not a change in the app. */
const LOOPBACK_ORIGIN = /\b(?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/g;

export function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(LOOPBACK_ORIGIN, "").trimEnd();
}

export type Loaded<T> = { status: "ok"; value: T } | { status: "absent" } | { status: "unreadable"; reason: string };

async function load<T>(read: Reader, snapshot: RevisionSnapshot, path: ArtifactPath | undefined, parse: (data: Buffer) => T): Promise<Loaded<T>> {
  if (!path) return { status: "absent" };
  try {
    return { status: "ok", value: parse(Buffer.from(await read(snapshot, path))) };
  } catch (error) {
    return { status: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** A blank page is a failed capture, as in the legacy comparison. */
export const loadPng = (read: Reader, snapshot: RevisionSnapshot, path?: ArtifactPath): Promise<Loaded<Buffer>> =>
  load(read, snapshot, path, (data) => {
    if (isUniformPng(data)) throw new Error("la captura quedó en blanco o de un solo color");
    return data;
  });

export const loadText = (read: Reader, snapshot: RevisionSnapshot, path?: ArtifactPath): Promise<Loaded<string>> =>
  load(read, snapshot, path, (data) => normalizeText(data.toString("utf8")));

function parseList(data: Buffer, line: (item: unknown) => string | undefined): string[] {
  const items = JSON.parse(data.toString("utf8")) as unknown;
  if (!Array.isArray(items)) throw new Error("se esperaba una lista");
  return [...new Set(items.map(line).filter((l): l is string => l !== undefined))].sort();
}

/** `"GET /api/contacts"` (what the capture engine writes) or `{ method, url }`. */
export const loadRequests = (read: Reader, snapshot: RevisionSnapshot, path?: ArtifactPath): Promise<Loaded<string[]>> =>
  load(read, snapshot, path, (data) => parseList(data, (item) => {
    if (typeof item === "string") return normalizeText(item);
    const { method, url } = (item ?? {}) as { method?: unknown; url?: unknown };
    if (typeof method !== "string" || typeof url !== "string") throw new Error("petición con formato desconocido");
    return `${method.toUpperCase()} ${normalizeText(url)}`;
  }));

/** Error lines, or `{ type | level, text | message }` entries of which only errors count. */
export const loadConsoleErrors = (read: Reader, snapshot: RevisionSnapshot, path?: ArtifactPath): Promise<Loaded<string[]>> =>
  load(read, snapshot, path, (data) => parseList(data, (item) => {
    if (typeof item === "string") return normalizeText(item);
    const entry = (item ?? {}) as { type?: unknown; level?: unknown; text?: unknown; message?: unknown };
    const text = entry.text ?? entry.message;
    if (typeof text !== "string") throw new Error("mensaje de consola con formato desconocido");
    return (entry.type ?? entry.level) === "error" ? normalizeText(text) : undefined;
  }));

/**
 * An error without the places of its stack: any change in the code moves them, and a minifier also renames the
 * functions, so the same error would look new in every version.
 */
const withoutPlaces = (error: string): string => error
  .replace(/\n\s*at [^\n]*?(?::\d+:\d+\)?|\((?:<anonymous>|native)\))/g, "")
  .replace(/(\.[cm]?js[^\s:%]*)(?::\d+:\d+|%3A\d+%3A\d+)/gi, "$1");

/** Errors that only head has. If the same error comes from more places than before, the extra ones are new. */
export function newErrors(before: readonly string[], after: readonly string[]): string[] {
  const known = new Map<string, number>();
  for (const error of before) known.set(withoutPlaces(error), (known.get(withoutPlaces(error)) ?? 0) + 1);
  const exact = new Set(before);
  // The literal ones first, so that the error reported is the one that was not there.
  return [...after.filter((e) => exact.has(e)), ...after.filter((e) => !exact.has(e))].filter((error) => {
    const left = known.get(withoutPlaces(error)) ?? 0;
    known.set(withoutPlaces(error), left - 1);
    return left <= 0;
  });
}
