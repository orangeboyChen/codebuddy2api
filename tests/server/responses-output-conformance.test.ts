import fs from 'node:fs';
import path from 'node:path';

import { NextRequest } from 'next/server';

import { updateSettings } from '@/lib/server/domain/config';
import {
  addCredential,
  resetCredentialRuntimeState,
} from '@/lib/server/domain/credentials';
import { handleResponsesRequest } from '@/lib/server/proxy/responses';
import { resetWebSearchProviders } from '@/lib/server/search';
import {
  expectResponsesObject,
  readSseEvents,
  type JsonRecord,
} from './output-conformance';

/**
 * `/v1/responses` output, checked against the Responses object the OpenAI
 * schema describes.
 *
 * The cases are the ones a client cannot recover from when they are wrong:
 * a tool call that comes back as something other than a `function_call` never
 * reaches the client's tool loop, and a provider-executed search that is not
 * announced as a `web_search_call` leaves citations pointing at a source the
 * client never saw requested.
 */

const SEARXNG_ENV_NAMES = ['SEARXNG_URL', 'SEARXNG_API_KEY'] as const;

const weatherTool = (): JsonRecord => ({
  name: 'get_weather',
  parameters: { type: 'object' },
  type: 'function',
});

describe('responses output conformance', () => {
  const tempRootDir = path.join(
    process.cwd(),
    '.tmp-responses-conformance-root',
  );
  const tempDataDir = path.join(tempRootDir, '.codebuddy_data');

  const cleanupDir = (): void => {
    fs.rmSync(tempRootDir, { force: true, recursive: true, maxRetries: 5 });
  };

  const clearSearchEnv = (): void => {
    for (const name of SEARXNG_ENV_NAMES) {
      delete process.env[name];
    }

    resetWebSearchProviders();
  };

  const makeJsonResponse = (payload: JsonRecord): Response =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  const makeSseResponse = (frames: string[]): Response =>
    new Response(frames.join('\n\n') + '\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });

  const makeRequest = (): NextRequest =>
    new NextRequest('http://localhost/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer responses-conformance-token' },
    });

  const weatherCallPayload = (): JsonRecord => ({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          content: null,
          role: 'assistant',
          tool_calls: [
            {
              id: 'call_weather_1',
              type: 'function',
              function: {
                arguments: '{"city":"Shanghai"}',
                name: 'get_weather',
              },
            },
          ],
        },
      },
    ],
    usage: {
      completion_tokens: 7,
      prompt_tokens: 11,
      prompt_tokens_details: { cache_creation_tokens: 2, cached_tokens: 3 },
      total_tokens: 18,
    },
  });

  const enableSearch = async (): Promise<void> => {
    process.env.SEARXNG_URL = 'https://searx.test';
    resetWebSearchProviders();
    await updateSettings({ CODEBUDDY_WEB_SEARCH_BACKEND: 'searxng' });
  };

  beforeEach(async () => {
    clearSearchEnv();
    resetCredentialRuntimeState();
    cleanupDir();
    fs.mkdirSync(tempDataDir, { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(tempRootDir);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.CODEBUDDY_AUTH_MODE = 'auto';
    await addCredential({
      bearer_token: 'responses-conformance-token',
      responses_passthrough: false,
      user_id: 'responses-conformance@example.com',
    });
  });

  afterEach(() => {
    clearSearchEnv();
    cleanupDir();
    vi.restoreAllMocks();
  });

  it('returns a response object that carries the required fields', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      makeJsonResponse(weatherCallPayload()) as unknown as Response,
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'what is the weather?',
      instructions: 'Answer briefly.',
      metadata: { conversation: 'conformance' },
      model: 'glm-5.1',
      tool_choice: 'auto',
      tools: [weatherTool()],
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expectResponsesObject(payload);
    // The request's own settings, readable back off the object a client was
    // handed, rather than dropped on the way through.
    expect(payload.instructions).toBe('Answer briefly.');
    expect(payload.metadata).toEqual({ conversation: 'conformance' });
    expect(payload.tool_choice).toBe('auto');
    expect(payload.tools).toHaveLength(1);
  });

  it('echoes empty settings when the request declared none', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      makeJsonResponse({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: 'It is warm.', role: 'assistant' },
          },
        ],
        usage: { completion_tokens: 4, prompt_tokens: 9, total_tokens: 13 },
      }) as unknown as Response,
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'what is the weather?',
      model: 'glm-5.1',
    });
    const payload = await response.json();

    expectResponsesObject(payload);
    expect(payload.tools).toEqual([]);
    expect(payload.tool_choice).toBe('auto');
    expect(payload.instructions).toBeNull();
    expect(payload.metadata).toEqual({});
    expect(payload.output_text).toBe('It is warm.');
  });

  it('reports a client tool call as a function_call the client can answer', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      makeJsonResponse(weatherCallPayload()) as unknown as Response,
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'what is the weather?',
      model: 'glm-5.1',
      tools: [weatherTool()],
    });
    const payload = (await response.json()) as JsonRecord;
    const output = payload.output as JsonRecord[];

    // Nothing to execute here, so the turn is one item: the call, handed back
    // for the client to resolve. A message alongside it would be a claim the
    // model answered instead of asking.
    expect(output).toHaveLength(1);
    expect(output[0]).toMatchObject({
      arguments: '{"city":"Shanghai"}',
      call_id: 'call_weather_1',
      name: 'get_weather',
      status: 'completed',
      type: 'function_call',
    });
    // The id a client keys its own bookkeeping off.
    expect(String(output[0].id)).toMatch(/^fc_/);
    expect(JSON.parse(String(output[0].arguments))).toEqual({
      city: 'Shanghai',
    });
  });

  it('splits cached and written tokens in the usage breakdown', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      makeJsonResponse(weatherCallPayload()) as unknown as Response,
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'what is the weather?',
      model: 'glm-5.1',
      tools: [weatherTool()],
    });
    const { usage } = (await response.json()) as JsonRecord;

    expect(usage).toMatchObject({
      input_tokens_details: { cache_write_tokens: 2, cached_tokens: 3 },
      output_tokens: 7,
      total_tokens: 18,
    });
  });

  it('forwards parallel replayed calls and their results in one assistant turn', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(makeJsonResponse(weatherCallPayload()));

    const response = await handleResponsesRequest(makeRequest(), {
      input: [
        { role: 'user', content: 'What is the weather in both cities?' },
        { type: 'reasoning', summary: ['Check both cities.'] },
        {
          type: 'function_call',
          name: 'get_weather',
          call_id: 'call_shanghai',
          arguments: '{"city":"Shanghai"}',
        },
        { type: 'reasoning', summary: [' Include Tokyo.'] },
        {
          type: 'function_call',
          name: 'get_weather',
          call_id: 'call_tokyo',
          arguments: '{"city":"Tokyo"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_tokyo',
          output: 'Rainy',
        },
        {
          type: 'function_call_output',
          call_id: 'call_shanghai',
          output: 'Sunny',
        },
        {
          type: 'function_call',
          name: 'get_weather',
          call_id: 'call_seoul',
          arguments: '{}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_seoul',
          output: 'Cloudy',
        },
      ],
      model: 'glm-5.1',
      tools: [weatherTool()],
    });

    expect(response.status).toBe(200);
    const upstreamBody = JSON.parse(
      String(fetchMock.mock.calls[0]?.[1]?.body),
    ) as JsonRecord;
    expect(upstreamBody.messages).toMatchObject([
      { role: 'user', content: 'What is the weather in both cities?' },
      {
        role: 'assistant',
        content: null,
        reasoning: 'Check both cities. Include Tokyo.',
        tool_calls: [
          {
            id: 'call_shanghai',
            function: { name: 'get_weather', arguments: '{"city":"Shanghai"}' },
          },
          {
            id: 'call_tokyo',
            function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_tokyo', content: 'Rainy' },
      { role: 'tool', tool_call_id: 'call_shanghai', content: 'Sunny' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_seoul' }] },
      { role: 'tool', tool_call_id: 'call_seoul', content: 'Cloudy' },
    ]);
  });

  it.each([false, true])(
    'replays mixed tool calls and assistant text as one turn (stream=%s)',
    async (stream) => {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          stream
            ? makeSseResponse([
                'data: {"choices":[{"delta":{"content":"done"}}]}',
                'data: [DONE]',
              ])
            : makeJsonResponse(weatherCallPayload()),
        );
      const response = await handleResponsesRequest(makeRequest(), {
        input: [
          { role: 'user', content: 'Check the workspace' },
          { role: 'assistant', content: 'First, ' },
          {
            type: 'function_call',
            namespace: 'workspace',
            name: 'inspect',
            call_id: 'call_inspect',
            arguments: '{}',
          },
          { role: 'assistant', content: 'then edit.' },
          {
            type: 'custom_tool_call',
            name: 'apply_patch',
            call_id: 'call_patch',
            input: '*** Begin Patch\n*** End Patch',
          },
          {
            type: 'custom_tool_call_output',
            call_id: 'call_patch',
            output: 'patched',
          },
          {
            type: 'function_call_output',
            call_id: 'call_inspect',
            output: 'inspected',
          },
          { role: 'assistant', content: 'Verify the result.' },
          {
            type: 'custom_tool_call',
            call_id: 'call_verify',
            name: 'apply_patch',
            arguments: 'fallback raw input',
          },
          {
            type: 'custom_tool_call_output',
            call_id: 'call_verify',
            output: 'verified',
          },
        ],
        model: 'glm-5.1',
        stream,
        tools: [
          {
            type: 'namespace',
            name: 'other',
            tools: [
              {
                type: 'function',
                name: 'inspect',
                parameters: { type: 'object' },
              },
            ],
          },
          {
            type: 'namespace',
            name: 'workspace',
            tools: [
              {
                type: 'function',
                name: 'inspect',
                parameters: { type: 'object' },
              },
            ],
          },
          { type: 'custom', name: 'apply_patch' },
        ],
      });

      expect(response.status).toBe(200);
      await response.text();
      const upstreamBody = JSON.parse(
        String(fetchMock.mock.calls[0]?.[1]?.body),
      );
      expect(upstreamBody.messages).toEqual([
        { role: 'user', content: 'Check the workspace' },
        {
          role: 'assistant',
          content: 'First, then edit.',
          tool_calls: [
            {
              id: 'call_inspect',
              type: 'function',
              function: { name: 'workspace__inspect', arguments: '{}' },
            },
            {
              id: 'call_patch',
              type: 'function',
              function: {
                name: 'apply_patch',
                arguments: JSON.stringify({
                  input: '*** Begin Patch\n*** End Patch',
                }),
              },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_patch', content: 'patched' },
        { role: 'tool', tool_call_id: 'call_inspect', content: 'inspected' },
        {
          role: 'assistant',
          content: 'Verify the result.',
          tool_calls: [
            {
              id: 'call_verify',
              type: 'function',
              function: {
                name: 'apply_patch',
                arguments: '{"input":"fallback raw input"}',
              },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_verify', content: 'verified' },
      ]);
    },
  );

  it('keeps structured assistant content and empty custom inputs when folding a call turn', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(makeJsonResponse(weatherCallPayload()));
    const response = await handleResponsesRequest(makeRequest(), {
      input: [
        {
          type: 'custom_tool_call',
          name: 'apply_patch',
          call_id: 'call_patch',
        },
        { role: 'assistant', content: 'Image: ' },
        {
          role: 'assistant',
          content: [
            { type: 'input_image', image_url: 'https://example.com/image.png' },
          ],
        },
        { role: 'assistant', content: ' finished' },
        {
          type: 'mcp_call',
          server_label: 'docs',
          name: 'inspect',
          call_id: 'call_inspect',
        },
        {
          type: 'custom_tool_call_output',
          call_id: 'call_patch',
          output: 'done',
        },
        { type: 'mcp_call_output', call_id: 'call_inspect', output: 'done' },
      ],
      model: 'glm-5.1',
      tools: [
        { type: 'custom', name: 'apply_patch' },
        {
          type: 'mcp',
          server_label: 'docs',
          name: 'inspect',
          parameters: { type: 'object' },
        },
      ],
    });
    expect(response.status).toBe(200);
    const upstreamBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(upstreamBody.messages).toEqual([
      {
        role: 'assistant',
        content: [
          'Image: ',
          {
            type: 'image_url',
            image_url: { url: 'https://example.com/image.png' },
          },
          ' finished',
        ],
        tool_calls: [
          {
            id: 'call_patch',
            type: 'function',
            function: { name: 'apply_patch', arguments: '{"input":""}' },
          },
          {
            id: 'call_inspect',
            type: 'function',
            function: { name: 'docs__inspect', arguments: '' },
          },
        ],
      },
      { role: 'tool', content: 'done', tool_call_id: 'call_patch' },
      { role: 'tool', content: 'done', tool_call_id: 'call_inspect' },
    ]);
  });

  it.each([false, true])(
    'keeps the selected namespace on a stored tool turn (stream=%s)',
    async (stream) => {
      const call = {
        id: 'call_inspect',
        type: 'function',
        function: { name: 'workspace__inspect', arguments: '{}' },
      };
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          stream
            ? makeSseResponse([
                'data: ' +
                  JSON.stringify({
                    choices: [
                      { delta: { tool_calls: [{ index: 0, ...call }] } },
                    ],
                  }),
                'data: [DONE]',
              ])
            : makeJsonResponse({
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: null,
                      tool_calls: [call],
                    },
                  },
                ],
              }),
        )
        .mockResolvedValueOnce(makeJsonResponse(weatherCallPayload()));
      const namespaceTool = (name: string) => ({
        type: 'namespace',
        name,
        tools: [
          { type: 'function', name: 'inspect', parameters: { type: 'object' } },
        ],
      });
      const first = await handleResponsesRequest(makeRequest(), {
        input: 'Inspect the workspace',
        model: 'glm-5.1',
        stream,
        tools: [namespaceTool('other'), namespaceTool('workspace')],
      });
      const payload = stream
        ? (readSseEvents(await first.text()).find(
            (event) => event.type === 'response.completed',
          )?.response as JsonRecord)
        : await first.json();
      expect(payload.output).toContainEqual(
        expect.objectContaining({
          type: 'function_call',
          namespace: 'workspace',
          call_id: 'call_inspect',
        }),
      );
      const followUp = await handleResponsesRequest(makeRequest(), {
        previous_response_id: String(payload.id),
        input: [
          {
            type: 'function_call_output',
            call_id: 'call_inspect',
            output: 'inspected',
          },
        ],
        model: 'glm-5.1',
      });
      expect(followUp.status).toBe(200);
      const upstreamBody = JSON.parse(
        String(fetchMock.mock.calls[1]?.[1]?.body),
      );
      expect(upstreamBody.messages).toContainEqual(
        expect.objectContaining({
          role: 'assistant',
          tool_calls: [call],
        }),
      );
      expect(upstreamBody.messages.at(-1)).toEqual({
        role: 'tool',
        tool_call_id: 'call_inspect',
        content: 'inspected',
      });
    },
  );

  it.each([false, true])(
    'emits native custom and search calls with their wire payloads (stream=%s)',
    async (stream) => {
      const calls = [
        {
          id: 'call_custom',
          type: 'function',
          function: {
            name: 'workspace__apply_patch',
            arguments: '{"input":"mock raw text"}',
          },
        },
        {
          id: 'call_search',
          type: 'function',
          function: { name: 'tool_search', arguments: '{"query":"mock"}' },
        },
      ];
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        stream
          ? makeSseResponse([
              'data: ' +
                JSON.stringify({
                  choices: [
                    {
                      delta: {
                        tool_calls: calls.map((c, index) => ({ index, ...c })),
                      },
                    },
                  ],
                }),
              'data: ' +
                JSON.stringify({
                  choices: [{ delta: {}, finish_reason: 'tool_calls' }],
                }),
              'data: [DONE]',
            ])
          : makeJsonResponse({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: calls,
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            }),
      );
      const response = await handleResponsesRequest(makeRequest(), {
        model: 'glm-5.1',
        input: 'mock',
        stream,
        tools: [
          {
            type: 'namespace',
            name: 'workspace',
            tools: [{ type: 'custom', name: 'apply_patch' }],
          },
          { type: 'tool_search' },
        ],
      });
      const events = stream ? readSseEvents(await response.text()) : [];
      const payload = stream
        ? (events.find((e) => e.type === 'response.completed')
            ?.response as JsonRecord)
        : await response.json();
      const output = payload.output as JsonRecord[];
      expect(output[0]).toMatchObject({
        type: 'custom_tool_call',
        call_id: 'call_custom',
        namespace: 'workspace',
        input: 'mock raw text',
      });
      expect(output[0].id).toMatch(/^ctc_/);
      expect(output[1]).toMatchObject({
        type: 'tool_search_call',
        call_id: 'call_search',
        execution: 'client',
        arguments: { query: 'mock' },
      });
      expect(output[1].id).toMatch(/^tsc_/);
      if (stream) {
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'response.custom_tool_call_input.delta',
            delta: 'mock raw text',
            item_id: output[0].id,
          }),
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'response.custom_tool_call_input.done',
            input: 'mock raw text',
            item_id: output[0].id,
          }),
        );
        expect(
          events.some(
            (e) => e.type === 'response.function_call_arguments.delta',
          ),
        ).toBe(false);
        const added = events.filter(
          (e) => e.type === 'response.output_item.added',
        );
        expect(added.map((e) => (e.item as JsonRecord).id)).toEqual(
          output.map((i) => i.id),
        );
      }
    },
  );

  it('preserves native tool events when a search turn has to be buffered', async () => {
    await enableSearch();
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('searx.test'))
        return makeJsonResponse({ results: [] });
      calls++;
      const tools =
        calls === 1
          ? [
              {
                id: 'call_web',
                type: 'function',
                function: { name: 'web_search', arguments: '{"query":"mock"}' },
              },
            ]
          : [
              {
                id: 'call_custom',
                type: 'function',
                function: { name: 'apply_patch', arguments: '{"input":"raw"}' },
              },
              {
                id: 'call_search',
                type: 'function',
                function: {
                  name: 'tool_search',
                  arguments: '{"query":"next"}',
                },
              },
            ];
      return makeJsonResponse({
        choices: [
          {
            message: { role: 'assistant', content: null, tool_calls: tools },
            finish_reason: 'tool_calls',
          },
        ],
      });
    });
    const response = await handleResponsesRequest(makeRequest(), {
      model: 'glm-5.1',
      input: 'mock',
      stream: true,
      tools: [
        { type: 'custom', name: 'apply_patch' },
        { type: 'tool_search' },
        { type: 'web_search_preview' },
      ],
    });
    const events = readSseEvents(await response.text());
    const completed = events.find((e) => e.type === 'response.completed')
      ?.response as JsonRecord;
    expect(completed.output).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'custom_tool_call',
          input: 'raw',
          call_id: 'call_custom',
        }),
        expect.objectContaining({
          type: 'tool_search_call',
          execution: 'client',
          arguments: { query: 'next' },
          call_id: 'call_search',
        }),
      ]),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'response.custom_tool_call_input.done',
        input: 'raw',
      }),
    );
  });

  it.each(['[]', '{"input":12}'])(
    'rejects an invalid custom wrapper: %s',
    async (argumentsText) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        makeSseResponse([
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        id: 'call_custom',
                        index: 0,
                        type: 'function',
                        function: {
                          name: 'apply_patch',
                          arguments: argumentsText,
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          'data: [DONE]',
        ]),
      );
      const response = await handleResponsesRequest(makeRequest(), {
        model: 'glm-5.1',
        input: 'mock',
        stream: true,
        tools: [{ type: 'custom', name: 'apply_patch' }],
      });
      const events = readSseEvents(await response.text());
      expect(events.some((e) => e.type === 'response.failed')).toBe(true);
      expect(events.some((e) => e.type === 'response.completed')).toBe(false);
    },
  );

  it('replays native tool search in a mixed stateless batch and makes discovered tools available', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(makeJsonResponse(weatherCallPayload()));
    await handleResponsesRequest(makeRequest(), {
      model: 'glm-5.1',
      input: [
        { role: 'user', content: 'mock' },
        {
          type: 'function_call',
          name: 'inspect',
          call_id: 'call_inspect',
          arguments: '{}',
        },
        {
          type: 'tool_search_call',
          call_id: 'call_search',
          execution: 'client',
          arguments: { query: 'mock' },
        },
        { type: 'function_call_output', call_id: 'call_inspect', output: 'ok' },
        {
          type: 'tool_search_output',
          call_id: 'call_search',
          execution: 'client',
          tools: [
            {
              type: 'function',
              name: 'discovered',
              parameters: { type: 'object' },
            },
          ],
        },
        {
          type: 'tool_search_call',
          execution: 'server',
          arguments: { query: 'already ran' },
        },
        { type: 'tool_search_output', execution: 'server', tools: [] },
      ],
      tools: [
        { type: 'function', name: 'inspect', parameters: { type: 'object' } },
        { type: 'tool_search' },
      ],
    });
    const body = JSON.parse(String(spy.mock.calls[0]?.[1]?.body));
    expect(body.messages.map((m: JsonRecord) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
    ]);
    expect(body.messages[1].tool_calls).toEqual([
      {
        id: 'call_inspect',
        type: 'function',
        function: { name: 'inspect', arguments: '{}' },
      },
      {
        id: 'call_search',
        type: 'function',
        function: { name: 'tool_search', arguments: '{"query":"mock"}' },
      },
    ]);
    expect(body.messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: JSON.stringify([
        {
          type: 'function',
          name: 'discovered',
          parameters: { type: 'object' },
        },
      ]),
    });
    expect(
      body.tools.map((t: { function: { name: string } }) => t.function.name),
    ).toContain('discovered');
  });

  it('replays a stored native search and its discovered tools through a session', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        makeJsonResponse({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: 'call_search',
                    type: 'function',
                    function: {
                      name: 'tool_search',
                      arguments: '{"query":"mock"}',
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(makeJsonResponse(weatherCallPayload()));
    const first = await handleResponsesRequest(makeRequest(), {
      model: 'glm-5.1',
      input: 'mock',
      tools: [{ type: 'tool_search' }],
    });
    const payload = await first.json();
    await handleResponsesRequest(makeRequest(), {
      previous_response_id: payload.id,
      input: [
        {
          type: 'tool_search_output',
          execution: 'client',
          call_id: 'call_search',
          tools: [
            {
              type: 'function',
              name: 'discovered',
              parameters: { type: 'object' },
            },
          ],
        },
      ],
    });
    const body = JSON.parse(String(spy.mock.calls[1]?.[1]?.body));
    expect(body.messages.slice(-2)).toEqual([
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: { name: 'tool_search', arguments: '{"query":"mock"}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'call_search',
        content: JSON.stringify([
          {
            type: 'function',
            name: 'discovered',
            parameters: { type: 'object' },
          },
        ]),
      },
    ]);
    expect(
      body.tools.map((t: { function: { name: string } }) => t.function.name),
    ).toEqual(['tool_search', 'discovered']);
  });

  it.each([
    [
      'premature EOF',
      [
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      id: 'call_x',
                      type: 'function',
                      index: 0,
                      function: { name: 'get_weather', arguments: '{"city":' },
                    },
                  ],
                },
              },
            ],
          }),
      ],
    ],
    [
      'invalid arguments with DONE',
      [
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      id: 'call_x',
                      type: 'function',
                      index: 0,
                      function: { name: 'get_weather', arguments: '{"city":' },
                    },
                  ],
                },
              },
            ],
          }),
        'data: [DONE]',
      ],
    ],
    [
      'embedded error',
      [
        'data: ' +
          JSON.stringify({
            error: { message: 'synthetic upstream rejected request' },
          }),
        'data: [DONE]',
      ],
    ],
    [
      'string error',
      ['data: ' + JSON.stringify({ error: 'synthetic error' }), 'data: [DONE]'],
    ],
    [
      'generic error',
      [
        'data: ' + JSON.stringify({ error: { code: 'unknown' } }),
        'data: [DONE]',
      ],
    ],
    ['malformed frame', ['data: {', 'data: [DONE]']],
  ] as const)(
    'does not complete or persist a broken stream: %s',
    async (_name, frames) => {
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(makeSseResponse([...frames]));
      const response = await handleResponsesRequest(makeRequest(), {
        model: 'glm-5.1',
        input: 'mock',
        stream: true,
        tools: [weatherTool()],
      });
      const events = readSseEvents(await response.text());
      expect(events.some((e) => e.type === 'response.completed')).toBe(false);
      expect(events.some((e) => e.type === 'response.failed')).toBe(true);
      const created = events.find((e) => e.type === 'response.created')
        ?.response as JsonRecord;
      const followup = await handleResponsesRequest(makeRequest(), {
        previous_response_id: String(created.id),
        input: 'next',
      });
      expect(followup.status).toBe(400);
      expect(spy).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['length', 'content_filter'])(
    'reports upstream %s as incomplete',
    async (finish_reason) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        makeSseResponse([
          'data: ' +
            JSON.stringify({
              choices: [{ delta: { content: 'partial' }, finish_reason }],
            }),
          'data: [DONE]',
        ]),
      );
      const response = await handleResponsesRequest(makeRequest(), {
        model: 'glm-5.1',
        input: 'mock',
        stream: true,
      });
      const events = readSseEvents(await response.text());
      expect(events.some((e) => e.type === 'response.completed')).toBe(false);
      const incomplete = events.find(
        (e) => e.type === 'response.incomplete',
      )?.response;
      expect(incomplete).toMatchObject({
        status: 'incomplete',
        incomplete_details: {
          reason:
            finish_reason === 'length' ? 'max_output_tokens' : 'content_filter',
        },
      });
    },
  );

  it('forwards and echoes a request that forbids parallel tool calls', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        makeJsonResponse(weatherCallPayload()) as unknown as Response,
      );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'what is the weather?',
      model: 'glm-5.1',
      parallel_tool_calls: false,
      tools: [weatherTool()],
    });
    const payload = await response.json();

    // Carried upstream, so the model is asked for one call at a time rather
    // than being free to batch them behind a setting the client never set.
    const upstreamBody = JSON.parse(
      String((fetchMock.mock.calls[0]?.[1] as RequestInit).body),
    ) as JsonRecord;
    expect(upstreamBody.parallel_tool_calls).toBe(false);
    // And reported back as what the client asked for, not as a default.
    expect(payload.parallel_tool_calls).toBe(false);
    expectResponsesObject(payload);
  });

  it('interleaves a provider-executed search with the prose around it', async () => {
    await enableSearch();
    let calls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('searx.test')) {
        return makeJsonResponse({
          results: [
            { content: 'snippet', title: 'Docs', url: 'https://docs.test' },
          ],
        }) as unknown as Response;
      }

      calls += 1;

      return makeJsonResponse(
        calls === 1
          ? {
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: 'Let me look that up.',
                    role: 'assistant',
                    tool_calls: [
                      {
                        id: 'call_search_1',
                        type: 'function',
                        function: {
                          arguments: '{"query":"shipping date"}',
                          name: 'web_search',
                        },
                      },
                    ],
                  },
                },
              ],
            }
          : {
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: 'It shipped in March, see https://docs.test',
                    role: 'assistant',
                  },
                },
              ],
              usage: {
                completion_tokens: 9,
                prompt_tokens: 21,
                total_tokens: 30,
              },
            },
      ) as unknown as Response;
    });

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'when did it ship?',
      model: 'glm-5.1',
      tools: [{ type: 'web_search_preview' }],
    });
    const payload = (await response.json()) as JsonRecord;
    expectResponsesObject(payload);

    const output = payload.output as JsonRecord[];
    // Prose, the search it asked for, then the answer the search produced —
    // the order the turn was written in, which is also the order a client
    // replays on the next request.
    expect(output.map((item) => item.type)).toEqual([
      'message',
      'web_search_call',
      'message',
    ]);

    const search = output[1];
    expect(search).toMatchObject({
      action: { query: 'shipping date', type: 'search' },
      status: 'completed',
      type: 'web_search_call',
    });

    const answer = (output[2].content as JsonRecord[])[0];
    const annotations = answer.annotations as JsonRecord[];
    expect(annotations).toHaveLength(1);
    // The cited span is the URL the model wrote, inside the text it is
    // annotating rather than past its end.
    expect(
      String(answer.text).slice(
        annotations[0].start_index as number,
        annotations[0].end_index as number,
      ),
    ).toBe('https://docs.test');
  });

  it('closes every streamed item and agrees with the object it completes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      makeSseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"call_weather_1","index":0,"type":"function","function":{"name":"get_weather","arguments":""}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"city\\":\\"Sha"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"nghai\\"}"}}]}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
        'data: [DONE]',
      ]) as unknown as Response,
    );

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'what is the weather?',
      instructions: 'Answer briefly.',
      metadata: { conversation: 'conformance' },
      model: 'glm-5.1',
      stream: true,
      tools: [weatherTool()],
    });
    const events = readSseEvents(await response.text());

    expect(events[0].type).toBe('response.created');
    expectResponsesObject(events[0].response);

    const added = events.filter(
      (event) => event.type === 'response.output_item.added',
    );
    const done = events.filter(
      (event) => event.type === 'response.output_item.done',
    );
    expect(added).toHaveLength(1);
    expect(done).toHaveLength(1);
    // The item is closed under the same id and index it was opened with, or a
    // client pairing the two sees an orphan.
    expect(done[0].item).toMatchObject({
      id: (added[0].item as JsonRecord).id,
    });
    expect(done[0].output_index).toBe(added[0].output_index);

    // The deltas are the only copy of the arguments a client assembling the
    // call has until the item closes, so they have to add up to it.
    const deltas = events
      .filter(
        (event) => event.type === 'response.function_call_arguments.delta',
      )
      .map((event) => String(event.delta));
    const completedItem = done[0].item as JsonRecord;
    expect(deltas.join('')).toBe(String(completedItem.arguments));
    expect(JSON.parse(deltas.join(''))).toEqual({ city: 'Shanghai' });

    const argumentsDone = events.find(
      (event) => event.type === 'response.function_call_arguments.done',
    );
    expect(argumentsDone?.arguments).toBe(completedItem.arguments);

    const completed = events.at(-1) as JsonRecord;
    expect(completed.type).toBe('response.completed');
    expectResponsesObject(completed.response);
    expect(
      (completed.response as JsonRecord).output as JsonRecord[],
    ).toHaveLength(1);
  });

  it('announces the lifecycle of a streamed server-side search', async () => {
    await enableSearch();
    // Clocked forward on every read, so a replay that stamped its own creation
    // time would not land in the same second as the announcement it follows.
    let clock = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      clock += 5_000;

      return clock;
    });
    let calls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('searx.test')) {
        return makeJsonResponse({
          results: [
            { content: 'snippet', title: 'Docs', url: 'https://docs.test' },
          ],
        }) as unknown as Response;
      }

      calls += 1;

      return makeJsonResponse(
        calls === 1
          ? {
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    content: 'Checking.',
                    role: 'assistant',
                    tool_calls: [
                      {
                        id: 'call_search_1',
                        type: 'function',
                        function: {
                          arguments: '{"query":"shipping date"}',
                          name: 'web_search',
                        },
                      },
                    ],
                  },
                },
              ],
            }
          : {
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: 'It shipped in March.',
                    role: 'assistant',
                  },
                },
              ],
              usage: {
                completion_tokens: 9,
                prompt_tokens: 21,
                total_tokens: 30,
              },
            },
      ) as unknown as Response;
    });

    const response = await handleResponsesRequest(makeRequest(), {
      input: 'when did it ship?',
      model: 'glm-5.1',
      stream: true,
      tools: [{ type: 'web_search_preview' }],
    });
    const events = readSseEvents(await response.text());
    const lifecycleTypes = events
      .filter((event) =>
        String(event.type).startsWith('response.web_search_call.'),
      )
      .map((event) => event.type);

    expect(lifecycleTypes).toEqual([
      'response.web_search_call.in_progress',
      'response.web_search_call.searching',
      'response.web_search_call.completed',
    ]);

    const lifecycleItemIds = new Set(
      events
        .filter((event) =>
          String(event.type).startsWith('response.web_search_call.'),
        )
        .map((event) => String(event.item_id)),
    );
    // One search, one id: a client watching for the item it was told about
    // has to see all three events under it.
    expect(lifecycleItemIds.size).toBe(1);

    const completed = events.at(-1) as JsonRecord;
    expect(completed.type).toBe('response.completed');
    expectResponsesObject(completed.response);

    const output = (completed.response as JsonRecord).output as JsonRecord[];
    expect(output.map((item) => item.type)).toEqual([
      'message',
      'web_search_call',
      'message',
    ]);
    expect(String(output[1].id)).toBe([...lifecycleItemIds][0]);
    // The turn ran after the response was announced, so the replay could
    // easily stamp a second, later creation time onto the same id.
    expect((completed.response as JsonRecord).created_at).toBe(
      (events[0].response as JsonRecord).created_at,
    );
  });
});
