import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  ledgerFetch,
  recordClaudeSdkResult,
  recordLlmCall,
  setLlmCallSink,
  startLlmCall,
  storeLlmCallSink,
  tokensFromUsage,
  LLM_CALL_PRUNE_INTERVAL_MS,
  type LlmCallRecord,
} from '../../src/services/worker/llm-call-ledger.js';
import {
  resetStreamingEndpointMemoryForTests,
  resolveStreamLiveness,
  sendChatCompletion,
  type ChatCompletionRequest,
} from '../../src/services/worker/streamed-chat-completion.js';
import { classifyOpenAICompatError } from '../../src/services/worker/OpenAICompatProvider.js';
import { askApiTarget } from '../../src/services/agent-runner/api-agent.js';

// The LLM call ledger: one metadata row per outbound request, recorded at the
// HTTP send (sendChatCompletion) and the plain-fetch call sites.

const URL_ = 'https://compat.example/v1/chat/completions';

let rows: LlmCallRecord[];
let fetchSpy: ReturnType<typeof spyOn> | null = null;

beforeEach(() => {
  rows = [];
  setLlmCallSink(record => { rows.push(record); });
  resetStreamingEndpointMemoryForTests();
});

afterEach(() => {
  setLlmCallSink(null);
  fetchSpy?.mockRestore();
  fetchSpy = null;
});

function mockFetch(...responses: Array<Response | Error>): void {
  let index = 0;
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
    const next = responses[Math.min(index++, responses.length - 1)];
    if (next instanceof Error) throw next;
    return next.clone();
  }) as unknown as typeof fetch);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function sse(events: unknown[]): Response {
  const text = events.map(event => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function request(overrides: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return {
    url: URL_,
    headers: { 'Content-Type': 'application/json' },
    body: { model: 'claude-sonnet-5-5-gmail', messages: [{ role: 'user', content: 'secret prompt text' }] },
    maxOutputTokens: 64,
    signal: new AbortController().signal,
    liveness: null,
    label: 'Compat',
    classify: input => classifyOpenAICompatError({ ...input, endpointLabel: 'Compat', requestUrl: URL_ }),
    ledger: { provider: 'openai-compatible', endpoint: 'westep', purpose: 'observation' },
    ...overrides,
  };
}

const REPLY = { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };

describe('sendChatCompletion ledger rows', () => {
  it('records one ok row with the tokens the reply reported', async () => {
    mockFetch(json({ ...REPLY, usage: { prompt_tokens: 1200, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 1000 } } }));
    await sendChatCompletion(request());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'openai-compatible',
      endpoint: 'westep',
      model: 'claude-sonnet-5-5-gmail',
      purpose: 'observation',
      outcome: 'ok',
      errorKind: null,
      httpStatus: 200,
      inputTokens: 1200,
      outputTokens: 80,
      cacheReadTokens: 1000,
    });
    expect(rows[0].latencyMs).toBeGreaterThanOrEqual(0);
    // metadata only: nothing of the prompt or the answer
    expect(JSON.stringify(rows[0])).not.toContain('secret prompt text');
  });

  it('records null tokens when the reply carries no usage', async () => {
    mockFetch(json(REPLY));
    await sendChatCompletion(request());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', inputTokens: null, outputTokens: null, cacheReadTokens: null });
  });

  it('records the usage chunk of a streamed reply', async () => {
    mockFetch(sse([
      { id: 'c1', model: 'served', choices: [{ index: 0, delta: { content: 'hi' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 50, completion_tokens: 5 } },
      '[DONE]',
    ]));
    await sendChatCompletion(request({ liveness: resolveStreamLiveness(5_000, 5_000) }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', inputTokens: 50, outputTokens: 5, cacheReadTokens: null });
  });

  it('records a rate-limited error with its status, and no tokens', async () => {
    mockFetch(json({ error: { message: 'slow down' } }, 429));
    await expect(sendChatCompletion(request())).rejects.toThrow();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'rate_limited', httpStatus: 429, inputTokens: null, outputTokens: null });
    expect(rows[0].errorKind).toBeTruthy();
  });

  it('records a network failure as unavailable with no status', async () => {
    mockFetch(new TypeError('fetch failed'));
    await expect(sendChatCompletion(request())).rejects.toThrow();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'unavailable', httpStatus: null });
  });

  it('records a 5xx as unavailable', async () => {
    mockFetch(json({ error: { message: 'upstream down' } }, 503));
    await expect(sendChatCompletion(request())).rejects.toThrow();
    expect(rows[0]).toMatchObject({ outcome: 'unavailable', httpStatus: 503 });
  });

  it('records an error carried in a 200 body as an error, not a served request', async () => {
    mockFetch(json({ error: { code: 429, message: 'quota' } }));
    await sendChatCompletion(request());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'rate_limited', httpStatus: 429 });
  });

  it('records each send of a max_completion_tokens resend as its own row', async () => {
    mockFetch(
      json({ error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } }, 400),
      json({ ...REPLY, usage: { prompt_tokens: 10, completion_tokens: 2 } }),
    );
    await sendChatCompletion(request());
    expect(rows.map(row => [row.outcome, row.httpStatus, row.errorKind])).toEqual([
      ['other', 400, 'max_tokens_refused'],
      ['ok', 200, null],
    ]);
  });

  it('records the send as aborted when our own signal cancelled it', async () => {
    const controller = new AbortController();
    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      controller.abort();
      throw new DOMException('aborted', 'AbortError');
    }) as unknown as typeof fetch);
    await expect(sendChatCompletion(request({ signal: controller.signal }))).rejects.toBeDefined();
    expect(rows[0]).toMatchObject({ outcome: 'aborted' });
  });

  it('never lets a failing sink break the request', async () => {
    setLlmCallSink(() => { throw new Error('database is locked'); });
    mockFetch(json(REPLY));
    const exchange = await sendChatCompletion(request());
    expect(exchange.status).toBe(200);
  });

  it('records nothing without a sink', async () => {
    setLlmCallSink(null);
    mockFetch(json(REPLY));
    await sendChatCompletion(request());
    expect(rows).toHaveLength(0);
  });
});

describe('plain-fetch call sites', () => {
  it('ledgerFetch records the status and the usage read from a clone, leaving the body to the caller', async () => {
    mockFetch(json({ ...REPLY, usage: { prompt_tokens: 7, completion_tokens: 3 } }));
    const fetchWithLedger = ledgerFetch({ provider: 'openai-compatible', model: 'm', purpose: 'work_view_copy' });
    const response = await fetchWithLedger(URL_, { method: 'POST', body: '{}' });
    expect(((await response.json()) as typeof REPLY).choices[0].message.content).toBe('ok');
    await Bun.sleep(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ purpose: 'work_view_copy', endpoint: 'primary', model: 'm', outcome: 'ok', inputTokens: 7, outputTokens: 3 });
  });

  it('askApiTarget records each send with the caller purpose', async () => {
    mockFetch(json({ ...REPLY, usage: { prompt_tokens: 40, completion_tokens: 4 } }));
    const answer = await askApiTarget(
      { provider: 'openai-compatible', url: URL_, apiKey: 'k', model: 'claude-sonnet-5-5-gmail' },
      'question',
      { purpose: 'work_view_refresh' },
    );
    expect(answer).toBe('ok');
    await Bun.sleep(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: 'openai-compatible', purpose: 'work_view_refresh', model: 'claude-sonnet-5-5-gmail', inputTokens: 40, outputTokens: 4 });
  });

  it('askApiTarget records a 401 refusal as auth', async () => {
    mockFetch(json({ error: { message: 'bad key' } }, 401));
    await expect(askApiTarget({ provider: 'openai-compatible', url: URL_, apiKey: 'k', model: 'm' }, 'q')).rejects.toThrow();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'auth', httpStatus: 401, purpose: 'other' });
  });
});

describe('Claude SDK turns', () => {
  it('records a result message with its usage and API time', () => {
    recordClaudeSdkResult(
      { provider: 'claude', model: 'sonnet', purpose: 'summary' },
      { subtype: 'success', is_error: false, duration_api_ms: 1500, usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 20 } },
      () => 10_000,
    );
    expect(rows[0]).toMatchObject({ occurredAtEpoch: 8_500, outcome: 'ok', inputTokens: 115, outputTokens: 20, cacheReadTokens: 100, latencyMs: 1500 });
  });

  it('records a failed turn as other with its subtype', () => {
    recordClaudeSdkResult({ provider: 'claude', purpose: 'observer' }, { subtype: 'error_during_execution', is_error: true });
    expect(rows[0]).toMatchObject({ outcome: 'other', errorKind: 'error_during_execution', inputTokens: null, latencyMs: null });
  });
});

describe('tokensFromUsage', () => {
  it('reads the OpenAI, Anthropic and Gemini shapes, and leaves missing counts null', () => {
    expect(tokensFromUsage({ prompt_tokens: 3, completion_tokens: 4 })).toEqual({ inputTokens: 3, outputTokens: 4, cacheReadTokens: null });
    expect(tokensFromUsage({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 9 })).toEqual({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 9 });
    expect(tokensFromUsage({ promptTokenCount: 5, candidatesTokenCount: 1, thoughtsTokenCount: 2, cachedContentTokenCount: 4 }))
      .toEqual({ inputTokens: 5, outputTokens: 3, cacheReadTokens: 4 });
    expect(tokensFromUsage(undefined)).toEqual({ inputTokens: null, outputTokens: null, cacheReadTokens: null });
    expect(tokensFromUsage({ prompt_tokens: 'x' })).toEqual({ inputTokens: null, outputTokens: null, cacheReadTokens: null });
  });
});

describe('startLlmCall', () => {
  it('records once: the first of ok or fail wins', () => {
    const call = startLlmCall({ provider: 'gemini', model: 'g', purpose: 'init' });
    call.ok(200);
    call.fail(new Error('late'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok', endpoint: 'primary' });
  });
});

describe('storeLlmCallSink', () => {
  it('inserts every row and prunes on the first one, then at most once per interval', () => {
    let now = 1_000;
    const inserted: LlmCallRecord[] = [];
    const prunes: number[] = [];
    const sink = storeLlmCallSink({
      recordLlmCall: record => { inserted.push(record); },
      pruneLlmCalls: at => { prunes.push(at ?? -1); return 0; },
    }, () => now);
    setLlmCallSink(sink);
    const row = { occurredAtEpoch: 1, provider: 'p', endpoint: 'primary', model: null, purpose: 'other', outcome: 'ok', errorKind: null, httpStatus: 200, inputTokens: null, outputTokens: null, cacheReadTokens: null, latencyMs: 1 } as LlmCallRecord;
    recordLlmCall(row);
    now += 1_000;
    recordLlmCall(row);
    now += LLM_CALL_PRUNE_INTERVAL_MS;
    recordLlmCall(row);
    expect(inserted).toHaveLength(3);
    expect(prunes).toEqual([1_000, 2_000 + LLM_CALL_PRUNE_INTERVAL_MS]);
  });
});
