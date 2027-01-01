import fs from 'node:fs';
import path from 'node:path';

import { NextRequest } from 'next/server';

const {
  deletePgSession,
  pgIndexSessions,
  pgSessions,
  readPgSession,
  writePgSession,
} = vi.hoisted(() => {
  const sessions = new Map<string, unknown>();
  const indexSessions = new Map<string, unknown>();

  return {
    deletePgSession: vi.fn(async (_namespace: string, key: string) => {
      sessions.delete(key);
    }),
    pgSessions: sessions,
    pgIndexSessions: indexSessions,
    readPgSession: vi.fn(async (_namespace: string, key: string) => {
      return sessions.get(key) ?? null;
    }),
    writePgSession: vi.fn(
      async (_namespace: string, key: string, value: unknown) => {
        sessions.set(key, value);
      },
    ),
  };
});

vi.mock('@/lib/server/storage', async (importOriginal) => {
  const storage = await importOriginal<typeof import('@/lib/server/storage')>();

  return {
    ...storage,
    deleteStorageJson: async (namespace: string, key: string) => {
      if (namespace === 'responses' || namespace === 'response-session-index') {
        if (namespace === 'response-session-index') {
          pgIndexSessions.delete(key);
        } else {
          await deletePgSession(namespace, key);
        }
        return;
      }

      await storage.deleteStorageJson(namespace, key);
    },
    getStorageBackendMeta: () => ({
      backend: 'pg' as const,
      encryptionEnabled: true,
      schema: 'codebuddy2api',
    }),
    listStorageJson: async <T>(namespace: string) => {
      if (namespace === 'responses' || namespace === 'response-session-index') {
        const sessions =
          namespace === 'response-session-index' ? pgIndexSessions : pgSessions;
        return [...sessions.entries()].map(([key, value]) => ({
          key,
          value: value as T,
        }));
      }

      return storage.listStorageJson<T>(namespace);
    },
    readStorageJson: async <T>(namespace: string, key: string) => {
      if (namespace === 'responses' || namespace === 'response-session-index') {
        return (
          namespace === 'response-session-index'
            ? pgIndexSessions.get(key)
            : await readPgSession(namespace, key)
        ) as T | null;
      }

      return storage.readStorageJson<T>(namespace, key);
    },
    writeStorageJson: async <T>(namespace: string, key: string, value: T) => {
      if (namespace === 'responses' || namespace === 'response-session-index') {
        if (namespace === 'response-session-index') {
          pgIndexSessions.set(key, value);
        } else {
          await writePgSession(namespace, key, value);
        }
        return;
      }

      await storage.writeStorageJson(namespace, key, value);
    },
  };
});

import {
  addCredential,
  listCredentials,
  resetCredentialRuntimeState,
} from '@/lib/server/domain/credentials';
import { handleMessagesRequest } from '@/lib/server/proxy/anthropic';
import {
  proxyChatCompletions,
  proxyResponsesUpstream,
  resolveProxyContextByCredentialFilename,
} from '@/lib/server/proxy/codebuddy';
import {
  handleResponsesRequest,
  resetResponseSessions,
} from '@/lib/server/proxy/responses';
import { MAX_RESPONSE_SESSION_BYTES } from '@/lib/server/proxy/responses/session';

const repoRoot = process.cwd();
const tempRootDir = path.join(repoRoot, '.tmp-test-responses-memory');

const cleanupTempState = (): void => {
  fs.rmSync(tempRootDir, { force: true, maxRetries: 5, recursive: true });
};

const makeRequest = (): NextRequest => {
  return new NextRequest('http://localhost/v1/responses', { method: 'POST' });
};

const makeChatResponse = (content: string): Response => {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }], model: 'gpt-5.5' }),
    { headers: { 'Content-Type': 'application/json' } },
  );
};

const makeChunkedResponse = (body: string): Response => {
  return new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
};

describe('Responses memory bounds', () => {
  beforeEach(async () => {
    cleanupTempState();
    resetCredentialRuntimeState();
    resetResponseSessions();
    pgSessions.clear();
    pgIndexSessions.clear();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.spyOn(process, 'cwd').mockReturnValue(tempRootDir);
    await addCredential({
      bearer_token: 'responses-memory-token',
      responses_passthrough: false,
      user_id: 'responses-memory@example.com',
    });
  });

  afterEach(() => {
    cleanupTempState();
  });

  it('uses PostgreSQL session storage and removes expired sessions', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(makeChatResponse('first response'))
      .mockResolvedValueOnce(makeChatResponse('follow-up response'))
      .mockResolvedValueOnce(makeChatResponse('pruned response'));

    const firstResponse = await handleResponsesRequest(makeRequest(), {
      input: 'start',
      model: 'gpt-5.5',
    });
    const firstPayload = (await firstResponse.json()) as { id: string };

    expect(writePgSession).toHaveBeenCalledWith(
      'responses',
      firstPayload.id,
      expect.objectContaining({ id: firstPayload.id }),
    );

    const followUpResponse = await handleResponsesRequest(makeRequest(), {
      input: 'continue',
      model: 'gpt-5.5',
      previous_response_id: firstPayload.id,
    });
    expect((await followUpResponse.json()).output_text).toBe(
      'follow-up response',
    );
    expect(readPgSession).toHaveBeenCalledWith('responses', firstPayload.id);

    const directlyExpiredId = 'resp_directly_expired';
    pgSessions.set(directlyExpiredId, {
      accessKeyId: null,
      createdAt: Date.now() - 60 * 60 * 1000 - 1,
      defaults: { instructions: null, tools: [] },
      id: directlyExpiredId,
      model: 'gpt-5.5',
      transcript: [],
    });
    const directlyExpiredResponse = await handleResponsesRequest(
      makeRequest(),
      {
        input: 'expired directly',
        model: 'gpt-5.5',
        previous_response_id: directlyExpiredId,
      },
    );
    expect(directlyExpiredResponse.status).toBe(400);
    expect(deletePgSession).toHaveBeenCalledWith(
      'responses',
      directlyExpiredId,
    );

    const expiredId = 'resp_expired';
    resetResponseSessions();
    await writePgSession('responses', expiredId, {
      accessKeyId: null,
      createdAt: Date.now() - 60 * 60 * 1000 - 1,
      defaults: { instructions: null, tools: [] },
      id: expiredId,
      model: 'gpt-5.5',
      transcript: [],
    });
    pgIndexSessions.set(expiredId, {
      bytes: 0,
      createdAt: Date.now() - 60 * 60 * 1000 - 1,
    });

    const pruneResponse = await handleResponsesRequest(makeRequest(), {
      input: 'trigger prune',
      model: 'gpt-5.5',
    });
    expect((await pruneResponse.json()).output_text).toBe('pruned response');
    expect(deletePgSession).toHaveBeenCalledWith('responses', expiredId);

    const expiredResponse = await handleResponsesRequest(makeRequest(), {
      input: 'expired',
      model: 'gpt-5.5',
      previous_response_id: expiredId,
    });
    expect(expiredResponse.status).toBe(400);
    expect(deletePgSession).toHaveBeenCalledWith('responses', expiredId);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('prunes expired PostgreSQL sessions before enforcing the byte budget', async () => {
    const expiredContent = 'x'.repeat(8 * 1024 * 1024);
    const expiredCreatedAt = Date.now() - 60 * 60 * 1000 - 1;
    Array.from({ length: 9 }).forEach((_, index) => {
      const id = `resp_expired_${index}`;
      pgSessions.set(id, {
        accessKeyId: null,
        createdAt: expiredCreatedAt,
        defaults: { instructions: null, tools: [] },
        id,
        model: 'gpt-5.5',
        transcript: [{ content: expiredContent, role: 'assistant' }],
      });
    });
    pgIndexSessions.clear();
    for (const id of Array.from(pgSessions.keys())) {
      pgIndexSessions.set(id, {
        bytes: 8 * 1024 * 1024,
        createdAt: expiredCreatedAt,
      });
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      makeChatResponse('pruned response'),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'trigger byte-budget prune',
      model: 'gpt-5.5',
    });

    expect(response.status).toBe(200);
    expect(deletePgSession).toHaveBeenCalledTimes(9);
    expect(pgSessions.size).toBe(1);
    expect(pgIndexSessions.size).toBe(1);
  });

  it('completes the stream when session persistence fails', async () => {
    writePgSession.mockRejectedValueOnce(new Error('database unavailable'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'storage failure',
      model: 'gpt-5.5',
      stream: true,
    });
    const text = await response.text();

    expect(text).toContain('response.error');
    expect(text).toContain('data: [DONE]');
  });

  it('starts a truncated transcript at a complete tool turn', async () => {
    const previousId = 'resp_tool_boundary';
    pgSessions.set(previousId, {
      accessKeyId: null,
      createdAt: Date.now(),
      defaults: { instructions: null, tools: [] },
      id: previousId,
      model: 'gpt-5.5',
      transcript: [
        { content: '{}', role: 'tool', tool_call_id: 'call-orphan' },
        { content: 'continue', role: 'user' },
      ],
    });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(makeChatResponse('continued'));

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'continue safely',
      model: 'gpt-5.5',
      previous_response_id: previousId,
    });
    expect(response.status).toBe(200);
    const requestBody = JSON.parse(
      String((fetchMock.mock.calls[0]?.[1] as RequestInit).body),
    ) as { messages: Array<{ role: string }> };
    expect(requestBody.messages[0]?.role).toBe('user');
  });

  it('does not persist an oversized response session', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      makeChatResponse('x'.repeat(MAX_RESPONSE_SESSION_BYTES)),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'large output',
      model: 'gpt-5.5',
    });

    expect(response.status).toBe(413);
    const payload = await response.json();
    expect(payload.error).toMatchObject({
      message: expect.stringContaining(
        'Response session exceeds the maximum size of 40 MiB',
      ),
      detail: { limit_bytes: MAX_RESPONSE_SESSION_BYTES },
    });
    expect(payload.error.detail.size_bytes).toBeGreaterThan(
      MAX_RESPONSE_SESSION_BYTES,
    );
    expect(writePgSession).not.toHaveBeenCalled();
  });

  it('maps Chat usage onto Responses usage for non-streamed requests', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'usage answer' } }],
          usage: {
            completion_tokens: 506,
            completion_tokens_details: { reasoning_tokens: 12 },
            prompt_tokens: 281734,
            prompt_tokens_details: { cached_tokens: 281408 },
            total_tokens: 282240,
          },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'usage please',
      model: 'gpt-5.5',
    });
    const payload = (await response.json()) as Record<string, unknown>;

    expect(payload.usage).toEqual({
      input_tokens: 281734,
      input_tokens_details: {
        cache_write_tokens: 0,
        cached_tokens: 281408,
      },
      output_tokens: 506,
      output_tokens_details: { reasoning_tokens: 12 },
      total_tokens: 282240,
    });
  });

  it('emits mapped usage in streamed response.completed events', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        'data: {"choices":[{"delta":{"content":"usage "}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"stream"}}]}\n\n' +
          'data: {"choices":[],"usage":{"prompt_tokens":281734,"completion_tokens":506,"total_tokens":282240,"prompt_tokens_details":{"cached_tokens":281408},"prompt_cache_hit_tokens":281408,"prompt_cache_miss_tokens":326,"completion_tokens_details":{"reasoning_tokens":12}}}\n\n' +
          'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'stream usage please',
      model: 'gpt-5.5',
      stream: true,
    });
    const body = await response.text();

    expect(body).toContain('"output_text":"usage stream"');
    expect(body).toContain('"input_tokens":281734');
    expect(body).toContain('"cached_tokens":281408');
    expect(body).toContain('"output_tokens":506');
    expect(body).toContain('"reasoning_tokens":12');
    expect(body).toContain('"total_tokens":282240');
  });

  it('reports zeroed Responses usage when upstream omits usage', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      makeChatResponse('no usage here'),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'missing usage',
      model: 'gpt-5.5',
    });
    const payload = (await response.json()) as Record<string, unknown>;

    expect(payload.usage).toEqual({
      input_tokens: 0,
      input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    });
  });

  it('does not double-count cache creation in the fallback total', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'derived totals' } }],
          usage: {
            completion_tokens: 3,
            prompt_tokens: 10,
            prompt_tokens_details: { cache_creation_tokens: 2 },
          },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'derive totals',
      model: 'gpt-5.5',
    });
    const payload = (await response.json()) as Record<string, unknown>;

    // prompt_tokens already includes cache creation, so it must not be
    // added again when computing the fallback total.
    expect(payload.usage).toEqual({
      input_tokens: 10,
      input_tokens_details: { cache_write_tokens: 2, cached_tokens: 0 },
      output_tokens: 3,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 13,
    });
  });

  it('sums split cache counters when upstream omits prompt_tokens', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'split counters' } }],
          usage: {
            completion_tokens: 506,
            prompt_cache_hit_tokens: 281408,
            prompt_cache_miss_tokens: 326,
          },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'split counters',
      model: 'gpt-5.5',
    });
    const payload = (await response.json()) as Record<string, unknown>;

    // Without prompt_tokens, the split counters must be summed so cached
    // tokens never exceed the reported input total.
    expect(payload.usage).toEqual({
      input_tokens: 281734,
      input_tokens_details: {
        cache_write_tokens: 0,
        cached_tokens: 281408,
      },
      output_tokens: 506,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 282240,
    });
  });

  it('bounds incomplete SSE frames in every proxy stream', async () => {
    const oversizedFrame = 'x'.repeat(1_000_001);
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          `${oversizedFrame}\n\ndata: {"choices":[{"delta":{"content":"responses"}}]}`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          `${oversizedFrame}\n\ndata: {"id":"chatcmpl_anthropic","model":"gpt-5.5","choices":[{"delta":{"content":"anthropic"}}]}\n\ndata: [DONE]`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          `${oversizedFrame}\n\ndata: {"id":"chatcmpl_chat","model":"gpt-5.5","choices":[{"delta":{"content":"chat"}}]}\n\ndata: [DONE]`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(makeChunkedResponse(oversizedFrame))
      .mockResolvedValueOnce(
        makeChunkedResponse(
          `${oversizedFrame}\n\ndata: {"choices":[{"delta":{"content":"complete"}}]}\n\n`,
        ),
      );

    const responsesStream = await handleResponsesRequest(makeRequest(), {
      input: 'stream responses',
      model: 'gpt-5.5',
      stream: true,
    });
    expect(await responsesStream.text()).toContain('response.failed');

    const anthropicStream = await handleMessagesRequest(
      new NextRequest('http://localhost/v1/messages', { method: 'POST' }),
      {
        max_tokens: 32,
        messages: [{ content: 'stream anthropic', role: 'user' }],
        model: 'gpt-5.5',
        stream: true,
      },
    );
    expect(await anthropicStream.text()).toContain('event: error');

    const credential = (await listCredentials()).credentials[0];
    const context = await resolveProxyContextByCredentialFilename(
      String(credential?.filename),
    );
    const chatStream = await proxyChatCompletions(
      new NextRequest('http://localhost/v1/chat/completions', {
        method: 'POST',
      }),
      {
        messages: [{ content: 'stream chat', role: 'user' }],
        model: 'gpt-5.5',
        stream: true,
      },
      context,
    );
    expect(await chatStream.text()).toContain('"content":"chat"');

    const passthroughStream = await proxyResponsesUpstream(makeRequest(), {
      input: 'stream passthrough',
      model: 'gpt-5.5',
      stream: true,
    });
    expect(await passthroughStream.text()).toContain('response.completed');

    const oversizedRemainder = await handleResponsesRequest(makeRequest(), {
      input: 'oversized remainder',
      model: 'gpt-5.5',
      stream: true,
    });
    expect(await oversizedRemainder.text()).toContain('response.failed');

    const oversizedComplete = await handleResponsesRequest(makeRequest(), {
      input: 'oversized complete frame',
      model: 'gpt-5.5',
      stream: true,
    });
    expect(await oversizedComplete.text()).toContain('response.failed');
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('rejects streamed output and tool arguments above their limits', async () => {
    const oversizedText = [
      'x'.repeat(900_000),
      'x'.repeat(900_000),
      'x'.repeat(300_001),
    ];
    const oversizedArguments = ['x'.repeat(900_000), 'x'.repeat(100_001)];
    const aggregateToolCalls = Array.from({ length: 75 }, (_, index) => ({
      function: { arguments: 'x'.repeat(900_000) },
      index,
    }));
    const aggregateToolPayload = aggregateToolCalls
      .map(
        (toolCall) =>
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [toolCall] } }] })}\n\n`,
      )
      .join('');
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          `data: {"choices":[{"delta":{"content":"${oversizedText[0]}"}}]}\n\ndata: {"choices":[{"delta":{"content":"${oversizedText[1]}"}}]}\n\ndata: {"choices":[{"delta":{"content":"${oversizedText[2]}"}}]}\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"${oversizedArguments[0]}"}}]}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"${oversizedArguments[1]}"}}]}}]}\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(aggregateToolPayload, {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      );

    const textResponse = await handleResponsesRequest(makeRequest(), {
      input: 'oversized output',
      model: 'gpt-5.5',
      stream: true,
    });
    expect(await textResponse.text()).toContain('response.error');

    const argumentResponse = await handleResponsesRequest(makeRequest(), {
      input: 'oversized arguments',
      model: 'gpt-5.5',
      stream: true,
    });
    expect(await argumentResponse.text()).toContain('response.error');

    const aggregateArgumentResponse = await handleResponsesRequest(
      makeRequest(),
      {
        input: 'aggregate oversized arguments',
        model: 'gpt-5.5',
        stream: true,
      },
    );
    expect(await aggregateArgumentResponse.text()).toContain('response.error');
  });

  it('retains tool argument deltas until an unnamed streaming tool is finalized', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'stream anonymous tool',
      model: 'gpt-5.5',
      stream: true,
    });
    const text = await response.text();

    expect(text).toContain('"name":"function"');
    expect(text).toContain('"arguments":"{}"');
    expect(text).toContain('response.function_call_arguments.done');
  });

  it('rejects unbounded streamed tool names and stops processing the frame batch', async () => {
    const oversizedName = 'x'.repeat(257);
    const trailingContent = 'should not be emitted';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: oversizedName } }] } }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: { content: trailingContent } }] })}\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'oversized tool name',
      model: 'gpt-5.5',
      stream: true,
    });
    const text = await response.text();

    expect(text).toContain('response.error');
    expect(text).not.toContain(trailingContent);
  });

  it('emits argument deltas after a streaming tool call is registered', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_registered","function":{"name":"lookup","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'stream registered tool',
      model: 'gpt-5.5',
      stream: true,
    });

    expect(await response.text()).toContain(
      'response.function_call_arguments.delta',
    );
  });

  it('keeps output_text delta events proportional to the delta, not the output', async () => {
    // Each delta event used to embed the whole accumulated text, so the total
    // bytes enqueued grew quadratically with the response size. Emitting the
    // item reference keeps the stream linear.
    const chunkCount = 40;
    const chunk = 'y'.repeat(500);
    const body = Array.from(
      { length: chunkCount },
      () =>
        `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`,
    ).join('');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(body + 'data: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'stream many deltas',
      model: 'gpt-5.5',
      stream: true,
    });

    const text = await response.text();
    const deltaEvents = text
      .split('\n\n')
      .filter((frame) => frame.includes('response.output_text.delta'))
      .map((frame) => {
        const dataLine = frame
          .split('\n')
          .find((line) => line.startsWith('data: '));

        return JSON.parse(String(dataLine).slice(6)) as Record<string, unknown>;
      });

    expect(deltaEvents).toHaveLength(chunkCount);

    // Ordering and ids stay intact...
    const itemIds = new Set(deltaEvents.map((event) => event.item_id));
    expect(itemIds.size).toBe(1);
    expect(deltaEvents[0]).toMatchObject({ delta: chunk });

    // ...but no delta carries the accumulated text. The last one would be
    // ~chunkCount * chunk bytes long if it did.
    for (const event of deltaEvents) {
      expect(event.item).toBeUndefined();
      expect(JSON.stringify(event).length).toBeLessThan(chunk.length * 3);
    }

    // The complete text still reaches the client once the output finishes.
    expect(text).toContain('response.output_text.done');
    expect(text).toContain(`"text":"${'y'.repeat(chunk.length * chunkCount)}"`);
  });

  it('closes a stream without repeating the completed item in every event', async () => {
    // The closing events each used to rebuild the completed item, and
    // `output_text.done` carried a whole item next to the text it was
    // announcing: five copies of the answer on the wire for one answer, and
    // every copy is a full-size string while it lives.
    const answer = 'z'.repeat(20_000);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'close the stream',
      model: 'gpt-5.5',
      stream: true,
    });

    const events = (await response.text())
      .split('\n\n')
      .map((frame) =>
        frame.split('\n').find((line) => line.startsWith('data: ')),
      )
      .filter((line): line is string => Boolean(line))
      .map((line) => line.slice(6).trim())
      .filter((payload) => payload !== '[DONE]')
      .map((payload) => JSON.parse(payload) as Record<string, unknown>);
    const byType = (type: string): Record<string, unknown> | undefined =>
      events.find((event) => event.type === type);

    // `output_item.done` is the event defined to carry the item...
    expect(byType('response.output_item.done')?.item).toMatchObject({
      content: [{ text: answer, type: 'output_text' }],
      role: 'assistant',
      status: 'completed',
      type: 'message',
    });

    // ...and `output_text.done` carries the text, not a second copy of it.
    expect(byType('response.output_text.done')).toMatchObject({
      text: answer,
    });
    expect(byType('response.output_text.done')?.item).toBeUndefined();

    // The completed response still carries both the item and the text.
    const completed = byType('response.completed')?.response as {
      output: Array<{ content: Array<{ text: string }> }>;
      output_text: string;
    };
    expect(completed.output_text).toBe(answer);
    expect(completed.output[0]?.content[0]?.text).toBe(answer);
  });

  it('rejects streamed reasoning above the limit that bounds streamed text', async () => {
    // `outputText` was bounded and the reasoning accumulator was not, so a
    // long chain of thought grew without limit — and the closing events hold
    // it three times over: the summary, the replayable blob and the completed
    // output. Reasoning models emit far more of it than they emit text.
    const oversized = [
      'r'.repeat(900_000),
      'r'.repeat(900_000),
      'r'.repeat(300_001),
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        oversized
          .map(
            (chunk) =>
              `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: chunk } }] })}\n\n`,
          )
          .join(''),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'oversized reasoning',
      model: 'gpt-5.5',
      stream: true,
    });

    expect(await response.text()).toContain('response.error');
  });
});
