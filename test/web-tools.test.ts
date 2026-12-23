import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type vscode from 'vscode';
import mock from './vscode-mock';
import {
  WEB_FETCH_MAX_CHARS,
  WebFetchTool,
  WebSearchTool,
  type WebToolDeps,
  type WebToolKind,
} from '../src/tools/web';
import { webToolCallPrice } from '../src/pricing';

const { LanguageModelTextPart } = mock;

const token = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => {} }),
} as unknown as vscode.CancellationToken;

let billed: WebToolKind[];
let fetchMock: ReturnType<typeof vi.fn>;

function deps(getApiKey: () => Promise<string | undefined> = async () => 'sk-test'): WebToolDeps {
  return {
    getApiKey,
    onBilledCall: (kind) => billed.push(kind),
    userAgent: 'deepseek-pilot/test',
  };
}

function respond(status: number, body: unknown): void {
  fetchMock.mockResolvedValueOnce(
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
  );
}

function options<T>(input: T): vscode.LanguageModelToolInvocationOptions<T> {
  return { input, toolInvocationToken: undefined };
}

async function text(result: Promise<vscode.LanguageModelToolResult>): Promise<string> {
  const content = (await result).content;
  expect(content).toHaveLength(1);
  return (content[0] as InstanceType<typeof LanguageModelTextPart>).value;
}

beforeEach(() => {
  billed = [];
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WebSearchTool', () => {
  const RESULT = {
    title: 'DeepSeek V4 model released',
    url: 'https://example.com/deepseek-v4',
    snippet: 'Short UI snippet.',
    summary: 'DeepSeek has released the V4 model.\nIt adds improved tool calling.',
    site_name: 'Example News',
    date: '2026-06-01T00:00:00+00:00',
    rerank_score: 2.4,
    authority: 3,
  };

  it('posts the query with the bearer key and formats ranked results', async () => {
    respond(200, { results: [RESULT, { title: '', url: 'https://b.example', snippet: 'Only a snippet', authority: -1 }] });

    const out = await text(new WebSearchTool(deps()).invoke(options({ query: ' DeepSeek V4 ' }), token));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.deepseek.com/v1/tools/search');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
    expect(JSON.parse(init.body as string)).toEqual({ query: 'DeepSeek V4' });

    expect(out).toContain('2 result(s) for "DeepSeek V4"');
    expect(out).toContain('1. DeepSeek V4 model released');
    expect(out).toContain('Example News · 2026-06-01 · authority 3/4 · relevance 2.4/3');
    // The model-facing summary wins over the UI snippet, on one line.
    expect(out).toContain('DeepSeek has released the V4 model. It adds improved tool calling.');
    expect(out).not.toContain('Short UI snippet.');
    // Unknown authority (-1) is omitted; the snippet stands in for a missing summary.
    expect(out).toContain('2. (untitled)');
    expect(out).toContain('Only a snippet');
    expect(out).not.toContain('authority -1');
    expect(billed).toEqual(['search']);
  });

  it('clamps count to the 1-50 range the API accepts', async () => {
    respond(200, { results: [RESULT] });
    await new WebSearchTool(deps()).invoke(options({ query: 'q', count: 80.4 }), token);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ query: 'q', count: 50 });
  });

  it('does not bill an empty result set', async () => {
    respond(200, { results: [] });
    const out = await text(new WebSearchTool(deps()).invoke(options({ query: 'nothing' }), token));
    expect(out).toContain('no results');
    expect(billed).toEqual([]);
  });

  it('rejects an over-long query without a network call', async () => {
    const out = await text(
      new WebSearchTool(deps()).invoke(options({ query: 'x'.repeat(10_001) }), token),
    );
    expect(out).toContain('at most 10000');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a query up to the 10,000-character limit', async () => {
    respond(200, { results: [RESULT] });
    const query = 'x'.repeat(10_000);
    await new WebSearchTool(deps()).invoke(options({ query }), token);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({ query });
  });

  it('asks for an API key when none is set', async () => {
    const out = await text(new WebSearchTool(deps(async () => undefined)).invoke(options({ query: 'q' }), token));
    expect(out).toContain('Set API Key');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('explains insufficient balance and rate limiting', async () => {
    respond(402, { error: { message: 'Insufficient Balance' } });
    respond(429, '');
    const tool = new WebSearchTool(deps());
    expect(await text(tool.invoke(options({ query: 'q' }), token))).toContain('insufficient balance');
    expect(await text(tool.invoke(options({ query: 'q' }), token))).toContain('Wait a moment');
    expect(billed).toEqual([]);
  });

  it('passes through the API error message and flags server errors as transient', async () => {
    respond(400, {
      error: { message: "'count' must be between 1 and 50", type: 'invalid_request_error' },
    });
    respond(503, 'Service Unavailable');
    const tool = new WebSearchTool(deps());
    expect(await text(tool.invoke(options({ query: 'q' }), token))).toContain(
      "HTTP 400: 'count' must be between 1 and 50",
    );
    expect(await text(tool.invoke(options({ query: 'q' }), token))).toContain('retry shortly');
  });
});

describe('WebFetchTool', () => {
  it('returns the page as Markdown under its title and bills once', async () => {
    respond(200, { title: 'Example article', content: '# Example article\n\nArticle content.' });

    const out = await text(
      new WebFetchTool(deps()).invoke(options({ url: 'https://example.com/article' }), token),
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.deepseek.com/v1/tools/fetch');
    expect(JSON.parse(init.body as string)).toEqual({ url: 'https://example.com/article' });
    expect(out.startsWith('# Example article\nSource: https://example.com/article\n')).toBe(true);
    expect(out).toContain('Article content.');
    expect(billed).toEqual(['fetch']);
  });

  it('truncates a page longer than the cap', async () => {
    respond(200, { title: 'Long', content: 'a'.repeat(WEB_FETCH_MAX_CHARS + 5) });
    const out = await text(
      new WebFetchTool(deps()).invoke(options({ url: 'https://example.com/long' }), token),
    );
    expect(out).toContain(`[Truncated: showing the first 100,000 of 100,005 characters.]`);
    expect(out.length).toBeLessThan(WEB_FETCH_MAX_CHARS + 200);
  });

  it.each([
    ['not a url', 'not an absolute URL'],
    ['ftp://example.com/file', 'only accepts http and https'],
    ['https://user:pass@example.com/', 'username or password'],
    [`https://example.com/${'a'.repeat(8200)}`, 'at most 8192'],
  ])('rejects %s without a network call', async (url, message) => {
    const out = await text(new WebFetchTool(deps()).invoke(options({ url }), token));
    expect(out).toContain(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('explains a page with no usable content and does not bill it', async () => {
    respond(404, { error: { message: 'no content' } });
    respond(200, { title: '', content: '   ' });
    const tool = new WebFetchTool(deps());
    expect(await text(tool.invoke(options({ url: 'https://example.com/a' }), token))).toContain(
      'could not retrieve usable content',
    );
    expect(await text(tool.invoke(options({ url: 'https://example.com/b' }), token))).toContain(
      'returned no content',
    );
    expect(billed).toEqual([]);
  });
});

describe('rate limits', () => {
  it('names the limit of the API that refused the call', async () => {
    respond(429, '');
    respond(429, '');
    const search = new WebSearchTool(deps()).invoke(options({ query: 'q' }), token);
    expect(await text(search)).toContain('100 requests per second');
    const page = new WebFetchTool(deps()).invoke(options({ url: 'https://example.com/a' }), token);
    expect(await text(page)).toContain('25 requests per second');
  });
});

describe('webToolCallPrice', () => {
  it('bills $0.75 / ¥5 per 1,000 calls in both tiers', () => {
    expect(webToolCallPrice('USD')).toBeCloseTo(0.00075, 10);
    expect(webToolCallPrice('CNY')).toBeCloseTo(0.005, 10);
  });
});
