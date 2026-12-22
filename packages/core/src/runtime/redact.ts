// Logs of project commands are shown to the person and stored in RuntimeFailure.logTail:
// they must not carry tokens or values of the host environment.

const REDACTED = "[redacted]";
const secretName = /(?:token|secret|passw(?:or)?d|passwd|api[_-]?key|private[_-]?key|credential|auth|cookie|session)/i;

const patterns: [RegExp, string][] = [
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [/\b(?:gh[pousr]_\w{16,}|github_pat_\w{16,}|npm_\w{16,}|glpat-[\w-]{16,}|xox[abprs]-[\w-]{10,}|sk-[\w-]{16,}|AKIA[0-9A-Z]{16})/g, REDACTED],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, REDACTED],
  [/((?:token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|credential)[\w-]*["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;&]+)/gi, `$1${REDACTED}`],
];

/** Mixed letters and digits, no spaces or path separators: looks generated, not a word like "production". */
const looksGenerated = (value: string): boolean => value.length >= 16 && /\d/.test(value) && /[a-z]/i.test(value) && !/[\s/\\]/.test(value);

export type Redactor = (text: string) => string;

export function createRedactor(env: NodeJS.ProcessEnv = process.env): Redactor {
  const values = Object.entries(env)
    .flatMap(([name, value]) => (value && ((value.length >= 6 && secretName.test(name)) || looksGenerated(value)) ? [value] : []))
    .sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text;
    for (const value of values) out = out.replaceAll(value, REDACTED);
    for (const [pattern, replacement] of patterns) out = out.replace(pattern, replacement);
    return out;
  };
}
