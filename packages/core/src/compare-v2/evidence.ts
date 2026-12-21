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
