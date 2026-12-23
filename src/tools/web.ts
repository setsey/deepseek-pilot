import vscode from 'vscode';
import { getApiUrl } from '../config';
import { logger } from '../logger';

/**
 * Agent-mode tools on DeepSeek's Search and Fetch APIs (opened 2026-10-17,
 * https://api-docs.deepseek.com/guides/search). Copilot Chat ships a local
 * `#fetch` but no web search, so `#webSearch` fills a real gap; `#webFetch`
 * fetches server-side and returns Markdown, which reaches some pages a local
 * fetch is blocked from. Both run on the user's DeepSeek key and bill per
 * successful request, so each billed call is reported through `onBilledCall`
 * for the session cost.
 */
export const WEB_SEARCH_TOOL_NAME = 'deepseek-pilot_webSearch';
export const WEB_FETCH_TOOL_NAME = 'deepseek-pilot_webFetch';

export type WebToolKind = 'search' | 'fetch';

export interface WebToolDeps {
  getApiKey: () => Promise<string | undefined>;
  onBilledCall: (kind: WebToolKind) => void;
  userAgent: string;
}

export interface WebSearchInput {
  query: string;
  count?: number;
}

export interface WebFetchInput {
  url: string;
}

// Request limits from the Search & Fetch guide. Checking them locally turns a
// guaranteed 400 into guidance the model can act on.
const MAX_QUERY_CHARS = 10_000;
const MAX_RESULT_COUNT = 50;
const MAX_URL_CHARS = 8192;

/**
 * Fetch returns the whole page with no size cap. Past this many characters
 * (roughly 25K tokens) the result is cut, so one long page can't swamp the
 * context window.
 */
export const WEB_FETCH_MAX_CHARS = 100_000;

interface SearchResult {
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  site_name?: string | null;
  date?: string | null;
  rerank_score?: number;
  authority?: number;
}

type PostResult = { ok: true; data: unknown } | { ok: false; message: string };

function textResult(text: string): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
}

const MISSING_KEY_MESSAGE =
  'No DeepSeek API key is set. Ask the user to run "DeepSeek Pilot: Set API Key".';

/** Turns the documented error statuses into guidance the model can act on. */
function describeHttpError(kind: WebToolKind, status: number, body: string): string {
  const api = kind === 'search' ? 'DeepSeek Search' : 'DeepSeek Fetch';
  switch (status) {
    case 401:
      return `${api} rejected the API key (401). Ask the user to update it with "DeepSeek Pilot: Set API Key".`;
    case 402:
      return `${api} failed: the DeepSeek account has insufficient balance (402).`;
    case 403:
      return `${api} refused this URL under its security policy (403).`;
    case 404:
      return kind === 'fetch'
        ? `${api} could not retrieve usable content from this URL (404): the page may be unavailable, blocked by the site, an unsupported content type, or empty.`
        : `${api} is not available at the configured base URL (404).`;
    case 429:
      return kind === 'search'
        ? `${api} rate limit reached (429; the account allows 100 requests per second). Wait a moment, then retry.`
        : `${api} rate limit reached (429; the account allows 25 requests per second, with a further limit per site). Wait a moment, then retry.`;
  }
  let detail = '';
  try {
    detail = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? '';
  } catch {
    /* not a JSON error body */
  }
  const transient =
    status === 408 || status >= 500 ? ' This is usually transient; retry shortly.' : '';
  return `${api} failed with HTTP ${status}${detail ? `: ${detail}` : ''}.${transient}`;
}

async function postJson(
  deps: WebToolDeps,
  kind: WebToolKind,
  body: object,
  token: vscode.CancellationToken,
): Promise<PostResult> {
  const apiKey = await deps.getApiKey();
  if (!apiKey) return { ok: false, message: MISSING_KEY_MESSAGE };

  const controller = new AbortController();
  const subscription = token.onCancellationRequested(() => controller.abort());
  try {
    const res = await fetch(getApiUrl(`v1/tools/${kind}`), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': deps.userAgent,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      logger.warn(`[tool] web${kind} HTTP ${res.status} ${text.slice(0, 200)}`);
      return { ok: false, message: describeHttpError(kind, res.status, text) };
    }
    return { ok: true, data: await res.json() };
  } catch (error) {
    if (token.isCancellationRequested) throw new vscode.CancellationError();
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(`[tool] web${kind} network error: ${reason}`);
    return { ok: false, message: `Could not reach DeepSeek: ${reason}` };
  } finally {
    subscription.dispose();
  }
}

/** One block per result, `summary` first: DeepSeek writes it for models to read. */
export function formatSearchResults(query: string, results: readonly SearchResult[]): string {
  const lines = [`DeepSeek Search returned ${results.length} result(s) for "${query}":`];
  results.forEach((result, i) => {
    const meta = [
      result.site_name,
      result.date?.slice(0, 10),
      typeof result.authority === 'number' && result.authority >= 0
        ? `authority ${result.authority}/4`
        : undefined,
      typeof result.rerank_score === 'number'
        ? `relevance ${result.rerank_score.toFixed(1)}/3`
        : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push('', `${i + 1}. ${result.title || '(untitled)'}`, `   ${result.url ?? ''}`);
    if (meta) lines.push(`   ${meta}`);
    const text = (result.summary || result.snippet || '').replace(/\s+/g, ' ').trim();
    if (text) lines.push(`   ${text}`);
  });
  return lines.join('\n');
}

export class WebSearchTool implements vscode.LanguageModelTool<WebSearchInput> {
  constructor(private readonly deps: WebToolDeps) {}

  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<WebSearchInput>,
    token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    const query = (options.input?.query ?? '').trim();
    if (!query) return textResult('No search query provided.');
    if ([...query].length > MAX_QUERY_CHARS) {
      return textResult(
        `The search query is ${[...query].length} characters; DeepSeek Search accepts at most ${MAX_QUERY_CHARS}. Shorten it and retry.`,
      );
    }

    const body: { query: string; count?: number } = { query };
    const count = options.input?.count;
    if (typeof count === 'number' && Number.isFinite(count)) {
      body.count = Math.min(MAX_RESULT_COUNT, Math.max(1, Math.round(count)));
    }

    const response = await postJson(this.deps, 'search', body, token);
    if (!response.ok) return textResult(response.message);

    const results = (response.data as { results?: SearchResult[] }).results ?? [];
    logger.info(`[tool] webSearch "${query}" -> ${results.length} result(s)`);
    // Empty result sets are not billed.
    if (results.length === 0) return textResult(`DeepSeek Search found no results for "${query}".`);
    this.deps.onBilledCall('search');
    return textResult(formatSearchResults(query, results));
  }

  prepareInvocation(
    options: vscode.LanguageModelToolInvocationPrepareOptions<WebSearchInput>,
  ): vscode.PreparedToolInvocation {
    return {
      invocationMessage: vscode.l10n.t('Searching the web for "{0}"', options.input?.query ?? ''),
    };
  }
}

/** Mirrors the API's URL rules so an invalid URL costs no round trip. */
function validateFetchUrl(raw: string): string | undefined {
  if (raw.length > MAX_URL_CHARS) {
    return `The URL is ${raw.length} characters; DeepSeek Fetch accepts at most ${MAX_URL_CHARS}.`;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `"${raw}" is not an absolute URL. Pass a full http:// or https:// address.`;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `DeepSeek Fetch only accepts http and https URLs, not ${url.protocol}`;
  }
  if (url.username || url.password) {
    return 'DeepSeek Fetch rejects URLs that embed a username or password.';
  }
  return undefined;
}

export class WebFetchTool implements vscode.LanguageModelTool<WebFetchInput> {
  constructor(private readonly deps: WebToolDeps) {}

  async invoke(
    options: vscode.LanguageModelToolInvocationOptions<WebFetchInput>,
    token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelToolResult> {
    const url = (options.input?.url ?? '').trim();
    if (!url) return textResult('No URL provided.');
    const invalid = validateFetchUrl(url);
    if (invalid) return textResult(invalid);

    const response = await postJson(this.deps, 'fetch', { url }, token);
    if (!response.ok) return textResult(response.message);

    const page = response.data as { title?: string; content?: string };
    const content = page.content ?? '';
    logger.info(`[tool] webFetch ${url} -> ${content.length} chars`);
    // Only a fetch that returns page content is billed.
    if (!content.trim()) return textResult(`DeepSeek Fetch returned no content for ${url}.`);
    this.deps.onBilledCall('fetch');

    const truncated = content.length > WEB_FETCH_MAX_CHARS;
    const parts = [
      `# ${page.title || url}`,
      `Source: ${url}`,
      '',
      truncated ? content.slice(0, WEB_FETCH_MAX_CHARS) : content,
    ];
    if (truncated) {
      parts.push(
        '',
        `[Truncated: showing the first ${WEB_FETCH_MAX_CHARS.toLocaleString('en-US')} of ${content.length.toLocaleString('en-US')} characters.]`,
      );
    }
    return textResult(parts.join('\n'));
  }

  prepareInvocation(
    options: vscode.LanguageModelToolInvocationPrepareOptions<WebFetchInput>,
  ): vscode.PreparedToolInvocation {
    return { invocationMessage: vscode.l10n.t('Fetching {0}', options.input?.url ?? '') };
  }
}

export function registerWebTools(context: vscode.ExtensionContext, deps: WebToolDeps): void {
  context.subscriptions.push(
    vscode.lm.registerTool(WEB_SEARCH_TOOL_NAME, new WebSearchTool(deps)),
    vscode.lm.registerTool(WEB_FETCH_TOOL_NAME, new WebFetchTool(deps)),
  );
}
