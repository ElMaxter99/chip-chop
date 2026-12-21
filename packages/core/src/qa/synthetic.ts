// Fixtures only hold invented data. This finds what looks real, in any fixture of any workstream.
const RULES: { what: string; pattern: RegExp; allowed?: RegExp }[] = [
  { what: "email outside example.com/.org/.net", pattern: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, allowed: /@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|[\w-]+\.(?:example|test|invalid))$/i },
  { what: "phone number outside 600 000 xxx", pattern: /(?<![\w.-])(?:\+34[ -]?)?[6789]\d{2}[ -]?\d{3}[ -]?\d{3}(?![\w-])/g, allowed: /^600[ -]?000[ -]?\d{3}$/ },
  { what: "Spanish id number", pattern: /(?<!\w)\d{8}-?[A-Z](?!\w)/g },
  { what: "access token", pattern: /eyJ[\w-]{10,}\.[\w-]{10,}|gh[pousr]_\w{20,}|AKIA[0-9A-Z]{16}|sk-[\w-]{20,}/g },
  {
    what: "URL of a real host", pattern: /\b(?:https?|wss?):\/\/[\w.-]*[\w](?::\d+)?/g,
    allowed: /\/\/(?:localhost|127\.0\.0\.1|(?:[\w-]+\.)*example\.(?:com|org|net)|(?:[\w-]+\.)+(?:example|test|invalid)|www\.w3\.org|json-schema\.org)(?::\d+)?$/,
  },
];

export function personalData(text: string): string[] {
  return RULES.flatMap(({ what, pattern, allowed }) => [...text.matchAll(pattern)].filter((m) => !allowed?.test(m[0])).map((m) => `${what}: ${m[0]}`));
}
