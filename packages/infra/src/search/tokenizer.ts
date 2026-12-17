/**
 * Deterministic tokenizer for the primitive index.
 *
 * - Lowercases (Unicode-aware).
 * - Splits on non-alphanumeric; also splits camelCase and snake_case / kebab-case.
 * - Drops common English stopwords and very short tokens (<2).
 * - Applies a minimal, predictable suffix stripper (not full Porter) to
 *   keep stemming inspectable and avoid surprises in search results.
 *
 * Ported unchanged from the reference branch's `infra/src/search/tokenizer.ts`.
 * @module search/tokenizer
 */

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'of', 'to', 'in', 'on', 'at',
  'by', 'for', 'with', 'as', 'is', 'it', 'this', 'that', 'these', 'those',
  'be', 'are', 'was', 'were', 'has', 'have', 'had', 'do', 'does', 'did',
  'not', 'no', 'so', 'than', 'then', 'into', 'from', 'via', 'you', 'your',
  'we', 'our', 'they', 'their', 'he', 'she', 'i', 'me', 'my'
]);

/**
 * Split camelCase/PascalCase into separate words.
 * @param word
 */
function splitCamel(word: string): string[] {
  return word.replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2').split(/\s+/);
}

/**
 * Very conservative stemmer: strips a single common English suffix.
 * @param token
 */
export function stem(token: string): string {
  if (token.length <= 3) {
    return token;
  }
  // Normalise -ies/-ied to -y first so singular/plural (and verb) pairs unify:
  // queries↔query, studied↔study. Without this, `queries` stemmed to `quer`
  // while `query` stayed `query`, so the two never matched.
  if (token.length > 4 && (token.endsWith('ies') || token.endsWith('ied'))) {
    return `${token.slice(0, -3)}y`;
  }
  // Order matters: longer suffixes first.
  const suffixes = ['ingly', 'edly', 'ing', 'ers', 'ier', 'ed', 'er', 'es', 'ly', 's'];
  for (const suf of suffixes) {
    if (token.length > suf.length + 2 && token.endsWith(suf)) {
      return token.slice(0, -suf.length);
    }
  }
  return token;
}

/**
 * Stemmer of keyword ranking version 2. Plurals follow Porter step 1a
 * (`sses` to `ss`, keep `ss`, otherwise drop the final `s`) before the other
 * suffixes, so a plural matches its singular: `databases` and `database`
 * both give `database`, where {@link stem} gives `databas` and `database`.
 * A plural in `ches`, `shes` or `xes` loses `es`, and a singular in `che`,
 * `she` or `xe` its `e`, so `branches` and `branch`, and `caches` and
 * `cache`, give one term each.
 * @param token Lowercased token.
 * @returns The stemmed token.
 */
export function stemV2(token: string): string {
  if (token.length <= 3) {
    return token;
  }
  if (token.length > 4 && (token.endsWith('ies') || token.endsWith('ied'))) {
    return `${token.slice(0, -3)}y`;
  }
  let word = token;
  if (word.endsWith('sses')) {
    return word.slice(0, -2);
  }
  if (/(?:ch|sh|x)es$/.test(word)) {
    word = word.slice(0, -2);
  } else if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    word = word.slice(0, -1);
  }
  // `branches` gives `branch`; so `cache` gives `cach`, as `caches` does.
  if (/(?:ch|sh|x)e$/.test(word)) {
    word = word.slice(0, -1);
  }
  for (const suf of ['ingly', 'edly', 'ing', 'ier', 'ed', 'er', 'ly']) {
    if (word.length > suf.length + 2 && word.endsWith(suf)) {
      return word.slice(0, -suf.length);
    }
  }
  return word;
}

export interface TokenizeOptions {
  stem?: boolean;
  keepStopwords?: boolean;
  /** Stemmer: `v1` ({@link stem}, default) or `v2` ({@link stemV2}). */
  stemmer?: 'v1' | 'v2';
  /** Split letters from digits, so `react18` gives `react` and `18`. Default: false. */
  splitDigits?: boolean;
}

function processToken(token: string, opts: TokenizeOptions): string | null {
  if (token.length < 2) {
    return null;
  }
  if (!opts.keepStopwords && STOPWORDS.has(token)) {
    return null;
  }
  if (opts.stem === false) {
    return token;
  }
  return opts.stemmer === 'v2' ? stemV2(token) : stem(token);
}

/**
 * Tokenise a string into a deterministic list of searchable terms.
 * @param input - Text to tokenise (may be null/undefined).
 * @param opts - Tokeniser options (stemming, stopword handling).
 */
export function tokenize(input: string | undefined | null, opts: TokenizeOptions = {}): string[] {
  if (!input) {
    return [];
  }
  const normalised = input.normalize('NFKC');
  const rawParts = normalised.split(/[^\p{L}\p{N}]+/u);
  return processRawParts(rawParts, opts);
}

function processRawParts(rawParts: string[], opts: TokenizeOptions): string[] {
  const out: string[] = [];
  for (const rawPart of rawParts) {
    if (!rawPart) {
      continue;
    }
    const tokens = extractTokensFromPart(rawPart, opts);
    out.push(...tokens);
  }
  return out;
}

function extractTokensFromPart(rawPart: string, opts: TokenizeOptions): string[] {
  const camelParts = splitCamel(rawPart);
  const parts = opts.splitDigits
    ? camelParts.flatMap((p) => p.split(/(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u))
    : camelParts;
  const subParts = parts.map((p) => p.toLowerCase());
  const tokens: string[] = [];
  for (const token of subParts) {
    const processed = processToken(token, opts);
    if (processed) {
      tokens.push(processed);
    }
  }
  return tokens;
}
