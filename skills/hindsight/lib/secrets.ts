export type SecretFinding = {
  field: string;
  label: string;
};

/**
 * High-confidence literal secret patterns aligned with lib/mcp-credentials.ts
 * plus userinfo-only URL credentials. Deliberately avoids flagging prose query
 * parameters such as `?key=` or `?token=`.
 */
export const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['openai-style key', /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/],
  ['GitHub token', /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/],
  ['GitHub fine-grained token', /github_pat_[A-Za-z0-9_]{20,}/],
  ['Slack token', /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ['AWS access key', /AKIA[0-9A-Z]{16}/],
  ['JWT', /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/],
  ['URL with embedded credentials', /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s:@]+:[^/?#\s@]+@/],
];

const GLOBAL_SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = SECRET_PATTERNS.map(([label, pattern]) => [
  label,
  new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`),
]);

export function detectSecret(text: string): string | null {
  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) return label;
  }
  return null;
}

export function redactSecrets(text: string): string {
  let redacted = text;
  for (const [label, pattern] of GLOBAL_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    redacted = redacted.replace(pattern, `[SECRET_REDACTED:${label}]`);
  }
  return redacted;
}

export function detectEntrySecret(entry: {
  context?: string;
  insight?: string;
  tags?: readonly string[];
  file_paths?: readonly string[];
}): SecretFinding | null {
  if (typeof entry.context === 'string') {
    const label = detectSecret(entry.context);
    if (label !== null) return { field: 'context', label };
  }
  if (typeof entry.insight === 'string') {
    const label = detectSecret(entry.insight);
    if (label !== null) return { field: 'insight', label };
  }
  if (Array.isArray(entry.tags)) {
    for (let i = 0; i < entry.tags.length; i += 1) {
      const label = detectSecret(entry.tags[i]);
      if (label !== null) return { field: `tags[${i}]`, label };
    }
  }
  if (Array.isArray(entry.file_paths)) {
    for (let i = 0; i < entry.file_paths.length; i += 1) {
      const label = detectSecret(entry.file_paths[i]);
      if (label !== null) return { field: `file_paths[${i}]`, label };
    }
  }
  return null;
}
