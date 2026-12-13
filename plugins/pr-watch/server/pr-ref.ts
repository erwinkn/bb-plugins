export interface ParsedPrRef {
  /** Canonical lowercase GitHub PR URL: `https://github.com/owner/repo/pull/123`. */
  url: string;
  /** Lowercase repository owner. */
  owner: string;
  /** Lowercase repository name. */
  name: string;
  /** Lowercase `owner/repo`. */
  repo: string;
  /** Positive integer pull request number. */
  number: number;
}

const URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const SHORT_RE = /^([\w.-]+)\/([\w.-]+)#(\d+)$/;

/**
 * Parse a GitHub pull request URL (`https://github.com/owner/repo/pull/123`)
 * or shorthand (`owner/repo#123`) into canonical parts, or `null` if invalid.
 */
export function parsePrRef(ref: string): ParsedPrRef | null {
  const trimmed = ref.trim();
  const match = URL_RE.exec(trimmed) ?? SHORT_RE.exec(trimmed);
  if (!match) return null;
  const owner = match[1]!.toLowerCase();
  const name = match[2]!.toLowerCase();
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const repo = `${owner}/${name}`;
  return {
    url: `https://github.com/${repo}/pull/${number}`,
    owner,
    name,
    repo,
    number,
  };
}

export function canonicalPrUrl(ref: string): string | null {
  return parsePrRef(ref)?.url ?? null;
}
