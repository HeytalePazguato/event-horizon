/**
 * Secret scanner — decides whether a file read may be retained in the read cache / digests.
 *
 * Two layers, per the 3.3.0 security notes ("denylist + entropy scan"):
 *   1. Path denylist (`isSecretPath`) — `.env*`, key/cert stores, credential/secret names,
 *      ~/.ssh|.aws|.gnupg, and anything the workspace `.gitignore` covers.
 *   2. Content scan (`containsSecret`) — well-known token prefixes plus high-entropy tokens.
 *
 * Pure module: no `vscode` import, no I/O, no dependencies.
 *
 * Entropy heuristics (kept deliberately conservative to limit false positives):
 *   - Candidate tokens are runs of `[A-Za-z0-9+/=_-]` of at least 32 chars.
 *   - Lockfile integrity values (`sha1-`/`sha256-`/`sha384-`/`sha512-<base64>`) are stripped first.
 *   - Hex-only tokens: need a digit and a letter, Shannon entropy >= 3.0 (16-symbol alphabet
 *     tops out at 4.0). Exactly-40-char hex is treated as a git SHA and ignored.
 *   - Other tokens: need lowercase, uppercase AND a digit (real random keys have all three;
 *     long camelCase identifiers, paths and kebab-case names usually do not) and entropy >= 4.0.
 *   - Only the first MAX_SCAN_CHARS (~1 MB) of content is scanned.
 */

const MAX_SCAN_CHARS = 1_000_000;

// ── Path denylist ────────────────────────────────────────────────────────────

const SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'];
const SECRET_EXACT_NAMES = new Set(['.npmrc', '.netrc', '.pgpass', '.git-credentials']);
const SECRET_NAME_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa'];
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg']);
const ENV_TEMPLATE_SUFFIXES = new Set(['example', 'sample', 'template']);

export interface SecretPathOptions {
  /** Returns true when the (absolute or relative) path is covered by the workspace .gitignore. */
  isIgnored?: (filePath: string) => boolean;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/');
}

export function isSecretPath(filePath: string, opts?: SecretPathOptions): boolean {
  const norm = normalizePath(filePath);
  const segments = norm.split('/').filter(Boolean);
  const base = (segments[segments.length - 1] ?? '').toLowerCase();

  // Directories (every segment except the file name itself).
  for (let i = 0; i < segments.length - 1; i++) {
    if (SECRET_DIRS.has(segments[i].toLowerCase())) return true;
  }

  if (base === '.env') return true;
  if (base.startsWith('.env.')) {
    const suffix = base.slice('.env.'.length);
    if (!ENV_TEMPLATE_SUFFIXES.has(suffix)) return true;
  }
  if (SECRET_EXACT_NAMES.has(base)) return true;
  if (SECRET_EXTENSIONS.some((ext) => base.endsWith(ext))) return true;
  if (SECRET_NAME_PREFIXES.some((p) => base.startsWith(p))) return true;
  if (base.includes('credentials') || base.includes('secret')) return true;

  if (opts?.isIgnored?.(filePath)) return true;
  return false;
}

// ── Gitignore matcher (common subset) ────────────────────────────────────────

/** One step of a pattern: a character code, or one of these. */
const ANY_CHAR = -1; // `?`: one character except a slash
const STAR = -2; // `*`: any characters except slashes
const DEEP = -3; // `**`: any characters
/** `**` followed by a slash: nothing, or any characters up to a slash. Always the pair OPTIONAL_DIRS, DIRS. */
const OPTIONAL_DIRS = -4;
const DIRS = -5;

const SLASH = 47;

/** Steps times characters for one path, about 200 ms. Thousands of ordinary rules stay far below it. */
const MAX_MATCH_WORK = 20_000_000;

interface GitignoreRule {
  steps: Int32Array;
  /** Shortest path that the rule can match. */
  minLength: number;
  negate: boolean;
  dirOnly: boolean;
}

function compileGlob(glob: string, anchored: boolean): Pick<GitignoreRule, 'steps' | 'minLength'> {
  const steps: number[] = anchored ? [] : [OPTIONAL_DIRS, DIRS];
  let minLength = 0;
  // Repetitions that add nothing are left out, so there are at most four steps for each character of minLength.
  const addStar = (): void => {
    const last = steps.at(-1);
    if (last !== STAR && last !== DEEP) steps.push(STAR);
  };
  const addDeep = (): void => {
    while (steps.length > 0 && [STAR, DEEP, OPTIONAL_DIRS, DIRS].includes(steps[steps.length - 1])) steps.pop();
    steps.push(DEEP);
  };
  const addDirs = (): void => {
    const last = steps.at(-1);
    if (last !== DEEP && last !== DIRS) steps.push(OPTIONAL_DIRS, DIRS);
  };
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === '*') {
      if (glob[i + 1] !== '*') {
        addStar();
      } else if (glob[i + 2] === '/') {
        addDirs();
        i += 2;
      } else {
        addDeep();
        i += 1;
      }
    } else {
      steps.push(glob[i] === '?' ? ANY_CHAR : glob.charCodeAt(i));
      minLength++;
    }
  }
  return { steps: Int32Array.from(steps), minLength };
}

/**
 * Calls `onMatch` with the end of every part of `text` from its start up to a
 * slash or its end that the steps match. It follows all possibilities at once
 * instead of trying them one after another, so its time is at most the length
 * of the text times the number of steps, whatever the pattern.
 */
function matchPrefixes(steps: Int32Array, text: string, onMatch: (end: number) => void): void {
  const count = steps.length;
  // reached[i]: the steps before i match the text read so far.
  let reached = new Uint8Array(count + 1);
  let next = new Uint8Array(count + 1);
  reached[0] = 1;
  for (let at = 0; ; at++) {
    const code = at < text.length ? text.charCodeAt(at) : SLASH;
    let isAlive = false;
    next.fill(0);
    for (let i = 0; i < count; i++) {
      if (!reached[i]) continue;
      const step = steps[i];
      if (step === OPTIONAL_DIRS) {
        reached[i + 1] = 1;
        reached[i + 2] = 1;
        continue;
      }
      if (step === STAR || step === DEEP) reached[i + 1] = 1;
      if (step === DEEP || step === DIRS || (step === STAR && code !== SLASH)) {
        next[i] = 1;
        isAlive = true;
      }
      if (step === code || (step === ANY_CHAR && code !== SLASH) || (step === DIRS && code === SLASH)) {
        next[i + 1] = 1;
        isAlive = true;
      }
    }
    if (reached[count] && code === SLASH) onMatch(at);
    if (!isAlive || at >= text.length) return;
    [reached, next] = [next, reached];
  }
}

function parseGitignore(text: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trimEnd();
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;
    // A slash at the start or middle anchors the pattern to the .gitignore's directory.
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    rules.push({ ...compileGlob(line, anchored), negate, dirOnly });
  }
  return rules;
}

/**
 * Build a matcher from `.gitignore` text. Returned function takes an absolute path and reports
 * whether it is ignored. Supports blank/comment lines, `*`, `?`, `**`, trailing `/` (dirs only),
 * leading `/` anchoring and `!` negation. A path under an ignored directory is ignored.
 * Paths outside `rootDir` are never ignored. Every path counts as ignored if the rules are too
 * many to check them all in a short time.
 */
export function createGitignoreMatcher(
  gitignoreText: string,
  rootDir: string,
): (absPath: string) => boolean {
  const rules = parseGitignore(gitignoreText);
  const root = normalizePath(rootDir).replace(/\/+$/, '');
  const rootLower = root.toLowerCase();

  return (absPath: string): boolean => {
    if (rules.length === 0) return false;
    const norm = normalizePath(absPath);
    if (norm.toLowerCase() !== rootLower && !norm.toLowerCase().startsWith(rootLower + '/')) {
      return false;
    }
    const rel = norm.slice(root.length).replace(/^\/+/, '');
    if (!rel) return false;
    const clean = rel.split('/').filter(Boolean).join('/');

    // The file itself and each folder above it, by the end of their paths. The last matching rule
    // decides for each one, and an ignored folder wins.
    const ignored = new Map<number, boolean>();
    let work = 0;
    for (const rule of rules) {
      if (rule.minLength > clean.length) continue;
      work += rule.steps.length * (clean.length + 1);
      if (work > MAX_MATCH_WORK) return true;
      matchPrefixes(rule.steps, clean, (end) => {
        if (!rule.dirOnly || end < clean.length) ignored.set(end, !rule.negate);
      });
    }
    return [...ignored.values()].includes(true);
  };
}

// ── Content scan ─────────────────────────────────────────────────────────────

const KNOWN_SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{10,}/, // Anthropic
  /\bgh[pos]_[A-Za-z0-9]{30,}/, // GitHub ghp_ / gho_ / ghs_
  /\bgithub_pat_[A-Za-z0-9_]{20,}/, // GitHub fine-grained PAT
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, // AWS access key id
  /\bxox[bp]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAIza[0-9A-Za-z_-]{35}/, // Google API key
  /\bglpat-[A-Za-z0-9_-]{20,}/, // GitLab PAT
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/, // PEM private keys
];

/** OpenAI-style. Needs a digit, which skips "sk-some-long-name". */
const SK_RE = /\bsk-[A-Za-z0-9_-]{20,}/g;
const JWT_BODY_RE = /\.eyJ[A-Za-z0-9_-]{5,}(?=\.)/g;
const JWT_CHAR_RE = /[A-Za-z0-9_-]/;

/** A header and a body that both begin with `eyJ`. One pass: a single pattern would read a long run again from each `eyJ` in it. */
function containsJwt(text: string): boolean {
  for (const { index } of text.matchAll(JWT_BODY_RE)) {
    let start = index;
    while (start > 0 && JWT_CHAR_RE.test(text[start - 1])) start--;
    const run = text.slice(start, index);
    const header = run.search(/\beyJ/);
    if (header >= 0 && run.length - header >= 8) return true;
  }
  return false;
}

const INTEGRITY_RE = /\bsha(?:1|256|384|512)-[A-Za-z0-9+/=]+/g;
const TOKEN_RE = /[A-Za-z0-9+/=_-]{32,}/g;
const HEX_RE = /^[0-9a-fA-F]+$/;

export function shannonEntropy(s: string): number {
  if (!s) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function isHighEntropyToken(token: string): boolean {
  let end = token.length;
  while (token[end - 1] === '=') end--;
  const t = token.slice(0, end);
  if (t.length < 32) return false;
  const hasDigit = /\d/.test(t);
  if (HEX_RE.test(t)) {
    if (t.length === 40) return false; // git SHA
    return hasDigit && /[a-fA-F]/.test(t) && shannonEntropy(t) >= 3.0;
  }
  if (!hasDigit || !/[a-z]/.test(t) || !/[A-Z]/.test(t)) return false;
  return shannonEntropy(t) >= 4.0;
}

export function containsSecret(content: string): boolean {
  const text = content.length > MAX_SCAN_CHARS ? content.slice(0, MAX_SCAN_CHARS) : content;

  for (const re of KNOWN_SECRET_PATTERNS) {
    if (re.test(text)) return true;
  }
  for (const [key] of text.matchAll(SK_RE)) {
    if (/\d/.test(key)) return true;
  }
  if (containsJwt(text)) return true;

  const stripped = text.replace(INTEGRITY_RE, ' ');
  for (const m of stripped.matchAll(TOKEN_RE)) {
    if (isHighEntropyToken(m[0])) return true;
  }
  return false;
}

/** True when the file's content may be retained in the cache / digests. */
export function mayCache(filePath: string, content: string, opts?: SecretPathOptions): boolean {
  return !isSecretPath(filePath, opts) && !containsSecret(content);
}
