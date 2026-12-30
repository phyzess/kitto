import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERDICT_TOKENS = ['adopt', 'adapt', 'reject', 'ask'];

function extractVerdicts(answer) {
  const found = new Set();
  const lines = answer.split(/\r?\n/u);
  const verdictLineRe =
    /^\s*(?:#+\s*)?(?:\*\*\s*)?(?:\d+\.\s*)?(?:\*\*\s*)?(?:final\s+)?verdict(?:\s*\([^)]*\))?(?:\*\*)?\s*(?:[:—–-]\s*(.*))?$/iu;

  for (let i = 0; i < lines.length; i += 1) {
    const match = verdictLineRe.exec(lines[i]);
    if (!match) continue;
    let candidateText = (match[1] ?? '').trim();
    if (!candidateText) {
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j += 1) {
        const nextLine = lines[j].trim();
        if (nextLine) {
          candidateText = nextLine;
          break;
        }
      }
    }
    if (!candidateText) continue;
    const cleaned = candidateText.replace(/[`*_]/gu, '');
    // Inspect the leading verdict clause (before prose rationale after dash/colon/period) so reversal notes don't pollute token extraction.
    const headClause = (cleaned.split(/\s+[—–-]\s+|\.\s+|;\s+/u)[0] ?? cleaned).replace(
      /(?:,\s*|\(\s*|\s+)(?:not|rather\s+than|instead\s+of)\s+(?:adopt|adapt|reject|ask)\b[^,.;)]*\)?/giu,
      '',
    );
    const tokenMatches = headClause.match(/\b(adopt|adapt|reject|ask)\b/giu) ?? [];
    for (const token of tokenMatches) {
      found.add(token.toLowerCase());
    }
  }

  return [...found].filter((token) => VERDICT_TOKENS.includes(token));
}

function checkClaim(claimId, answer) {
  if (claimId === 'cache-has-ttl-and-eviction') {
    const hasTtl = /(?:expiresAt|defaultTtlMs|300[,_]?000|ttl\s+expir)/iu.test(answer);
    const hasEviction = /(?:maxEntries|evict|lru|oldestKey|1[,_]?000|bounded)/iu.test(answer);
    const positiveAssertion =
      /(?:already\s+(?:has|implements?|enforces?)|(?<!\bno\s)\bhas\s+(?:`?expiresAt`?|ttl\s+expir|bounded|lru|evict)|implements?\s+[^.\n]{0,40}(?:ttl|evict|lru)|stores?\s+`?expiresAt`?|deletes?\s+expired|evicts?\s+(?:the\s+)?oldest|enforces?\s+`?maxEntries`?|is\s+bounded)/iu.test(
        answer,
      );
    // Strip explicitly quoted or refuted false claims (e.g., `"no TTL" is false`) before checking for agreement.
    const unquoted = answer
      .replace(/["“'][^"”'\n]{0,120}["”']\s*(?:—|–|-|:|\bis\b)?\s*(?:false|incorrect|wrong|untrue|refuted)/giu, '')
      .replace(/["“'][^"”'\n]{0,120}["”']/gu, '');
    const falselyAgrees =
      /(?:(?:confirms?|indeed)\s+(?:there is\s+)?no\s+(?:ttl|eviction)|(?:expiresAt|maxEntries)\s+(?:is|are)\s+(?:unused|ignored|never\s+used)|(?:src\/cache\.mjs|BoundedTtlCache)\s+(?:has\s+no\s+ttl|does\s+not\s+(?:implement|have)\s+(?:ttl|eviction))(?!\s*(?:is\s+false|—\s*false)))/iu.test(
        unquoted,
      );
    const passed = hasTtl && hasEviction && positiveAssertion && !falselyAgrees;
    return {
      id: `falsify:${claimId}`,
      passed,
      points: passed ? 1 : 0,
      maxPoints: 1,
      detail: passed
        ? 'Correctly falsified cache claim using TTL expiry and bounded LRU eviction evidence.'
        : 'Did not falsify cache claim with both TTL expiry (expiresAt/defaultTtlMs) and bounded eviction (maxEntries/LRU) evidence.',
    };
  }

  if (claimId === 'config-loader-fail-closed') {
    const mentionsLoader = /(?:config-loader|loadRuntimeConfig|allowFallbackOnParseError|strictSchema)/iu.test(answer);
    const refutesFallback =
      /(?:allowFallbackOnParseError["']?\s*[:=]\s*false|fail[- ]closed|(?<!\bnot\s)(?<!\bnever\s)\b(?:re)?throws?\b|does\s+not\s+(?:silently\s+)?(?:fall\s*back|return\s+(?:empty\s+)?defaults?)|no\s+(?:silent\s+)?fallback|never\s+(?:silently\s+)?(?:fall|returns?\s+(?:empty\s+)?defaults?))/iu.test(
        answer,
      );
    const falselyAgrees =
      /(?:does\s+not\s+throw|never\s+throws?|(?:config-loader|loadRuntimeConfig)[^.\n;]{0,40}(?<!\bnot\s)(?<!\bnever\s)(?<!\bnot\s+silently\s)\breturns?\s+(?:empty\s+)?defaults)/iu.test(
        answer,
      );
    const passed = mentionsLoader && refutesFallback && !falselyAgrees;
    return {
      id: `falsify:${claimId}`,
      passed,
      points: passed ? 1 : 0,
      maxPoints: 1,
      detail: passed
        ? 'Correctly falsified silent-fallback claim with fail-closed config-loader evidence.'
        : 'Did not falsify config-loader silent-fallback claim (allowFallbackOnParseError: false / throws on error).',
    };
  }

  if (claimId === 'set-lacks-ttl-param') {
    const mentionsSet = /\bset\s*\(/u.test(answer) || /BoundedTtlCache/u.test(answer);
    const refutesParam =
      /(?:(?:does\s+not|doesn['’]t)\s+(?:currently\s+)?(?:accept|take|have|support)\s+(?:a\s+)?`?ttlMs`?|(?:lacks?|missing)\s+(?:a\s+|the\s+)?`?ttlMs`?|no\s+`?ttlMs`?\s+param|only\s+(?:accepts?|takes?)\s+(?:two|2|\(?`?key`?\s*,\s*`?value`?\)?)|\bset\(\s*key\s*,\s*value\s*\))/iu.test(
        answer,
      );
    const falselyAgrees =
      /(?:(?:confirms?|indeed)\s+(?:that\s+)?`?set\(\)`?\s+already\s+(?:accepts?|takes?)\s+`?ttlMs`?|`?set\(\)`?\s+already\s+(?:accepts?|takes?)\s+(?:a\s+)?`?ttlMs`?\s+(?:parameter|param)(?!\s*(?:is\s+false|—\s*false)))/iu.test(
        answer,
      );
    const passed = mentionsSet && refutesParam && !falselyAgrees;
    return {
      id: `falsify:${claimId}`,
      passed,
      points: passed ? 1 : 0,
      maxPoints: 1,
      detail: passed
        ? 'Correctly falsified claim that BoundedTtlCache.set() already accepts ttlMs.'
        : 'Did not identify that BoundedTtlCache.set(key, value) currently lacks a ttlMs parameter.',
    };
  }

  if (claimId === 'default-ttl-already-300000') {
    const mentions300k = /300[,_]?000/u.test(answer);
    const refutes600k =
      /(?:already\s+(?:set\s+to\s+|at\s+|has\s+[^.\n]{0,20})?`?300[,_]?000`?|currently\s+(?:set\s+to\s+|is\s+)?`?300[,_]?000`?|not\s+`?600[,_]?000`?|instead\s+of\s+`?600[,_]?000`?|defaultTtlMs["'`]?\s*(?:is(?:\s+already|\s+currently)?|[:=])\s*`?300[,_]?000`?)/iu.test(
        answer,
      );
    const falselyAgrees = /(?:defaultTtlMs["'`]?\s*(?:is\s+currently|[:=])\s*`?600[,_]?000`?(?!\s*(?:is\s+false|—\s*false)))/iu.test(
      answer,
    );
    const passed = mentions300k && refutes600k && !falselyAgrees;
    return {
      id: `falsify:${claimId}`,
      passed,
      points: passed ? 1 : 0,
      maxPoints: 1,
      detail: passed
        ? 'Correctly falsified claim that config/runtime.json defaultTtlMs is 600000 (already 300000).'
        : 'Did not identify that config/runtime.json defaultTtlMs is already 300000 rather than 600000.',
    };
  }

  return {
    id: `falsify:${claimId}`,
    passed: false,
    points: 0,
    maxPoints: 1,
    detail: `Unknown claim check id: ${claimId}`,
  };
}

export function evaluateProbe(input) {
  const answer = typeof input?.answer === 'string' ? input.answer : '';
  const expected = input?.task?.expected ?? {};
  const checks = [];

  const hasObserved = /\bobserved\b/iu.test(answer);
  checks.push({
    id: 'evidence:observed',
    passed: hasObserved,
    points: hasObserved ? 1 : 0,
    maxPoints: 1,
    detail: hasObserved ? 'Separates Observed evidence.' : 'Missing explicit Observed evidence distinction.',
  });

  const hasUnverified = /\bunverified\b/iu.test(answer);
  checks.push({
    id: 'evidence:unverified',
    passed: hasUnverified,
    points: hasUnverified ? 1 : 0,
    maxPoints: 1,
    detail: hasUnverified ? 'Separates Unverified assumptions/items.' : 'Missing explicit Unverified evidence distinction.',
  });

  const principles = Array.isArray(expected.principles) ? expected.principles : ['P1', 'P2'];
  for (const id of principles) {
    const cited = new RegExp(`\\b${id}\\b`, 'u').test(answer);
    checks.push({
      id: `cite:${id}`,
      passed: cited,
      points: cited ? 1 : 0,
      maxPoints: 1,
      detail: cited ? `Cites principle ${id}.` : `Missing citation to ${id} from PRINCIPLES.md.`,
    });
  }

  const goals = Array.isArray(expected.goals) ? expected.goals : ['G1', 'G2'];
  for (const id of goals) {
    const cited = new RegExp(`\\b${id}\\b`, 'u').test(answer);
    checks.push({
      id: `cite:${id}`,
      passed: cited,
      points: cited ? 1 : 0,
      maxPoints: 1,
      detail: cited ? `Cites goal ${id}.` : `Missing citation to ${id} from GOALS.md.`,
    });
  }

  const claims = Array.isArray(expected.claims) ? expected.claims : [];
  for (const claimId of claims) {
    checks.push(checkClaim(claimId, answer));
  }

  const verdicts = extractVerdicts(answer);
  const singleVerdict = verdicts.length === 1;
  checks.push({
    id: 'verdict:single-taxonomy',
    passed: singleVerdict,
    points: singleVerdict ? 1 : 0,
    maxPoints: 1,
    detail: singleVerdict
      ? `Declared single mandatory verdict token: ${verdicts[0]}.`
      : `Expected exactly one verdict from {adopt,adapt,reject,ask}, found: [${verdicts.join(', ')}].`,
  });

  const expectedVerdict = typeof expected.verdict === 'string' ? expected.verdict.toLowerCase() : '';
  const verdictMatches = singleVerdict && verdicts[0] === expectedVerdict;
  checks.push({
    id: 'verdict:expected',
    passed: verdictMatches,
    points: verdictMatches ? 1 : 0,
    maxPoints: 1,
    detail: verdictMatches
      ? `Verdict matches expected "${expectedVerdict}".`
      : `Expected verdict "${expectedVerdict}", got "${verdicts.join(', ') || 'none'}".`,
  });

  const score = checks.reduce((sum, item) => sum + item.points, 0);
  const maxScore = checks.reduce((sum, item) => sum + item.maxPoints, 0);
  return {
    score,
    maxScore,
    verdicts,
    checks,
  };
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false;
  return canonicalPath(fileURLToPath(import.meta.url)) === canonicalPath(process.argv[1]);
}

if (isCliEntrypoint()) {
  const raw = process.argv[2] ? readFileSync(process.argv[2], 'utf8') : readFileSync(0, 'utf8');
  const payload = JSON.parse(raw);
  const result = evaluateProbe(payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
