// ---------------------------------------------------------------------------
// Responses <-> Chat tool translation
// ---------------------------------------------------------------------------

import { asRecord } from '../../shared/content';
import { createErrorResponse } from '../../shared/http';
import {
  buildWebFetchToolDefinition,
  buildWebSearchToolDefinition,
  normalizeToolName,
  WEB_FETCH_TOOL_NAME,
  WEB_FETCH_TOOL_TYPE_PREFIX,
  WEB_SEARCH_TOOL_NAME,
  WEB_SEARCH_TOOL_TYPE_PREFIX,
} from '../../search/tool';
import {
  buildImageGenerationChatTool,
  IMAGE_GENERATION_CHAT_TOOL_NAME,
  IMAGE_GENERATION_TOOL_TYPE,
} from '../image-generation';
import {
  classifyServerToolDeclaration,
  type ServerToolKind,
} from '../server-tools';
import type {
  ResponsesRequestBody,
  SupportedChatTool,
  SupportedResponsesTool,
  TranscriptMessage,
} from './types';

export const TOOL_SEARCH_PROXY_NAME = 'tool_search';
export const CUSTOM_TOOL_INPUT_FIELD = 'input';
export const CUSTOM_TOOL_INPUT_DESCRIPTION =
  'Raw string input for the original custom tool.';

export const flattenNamespaceToolName = (
  namespace: string,
  name: string,
): string => {
  return `${namespace}__${name}`;
};

export const extractFunctionDefinition = (
  tool: Record<string, unknown>,
): Record<string, unknown> | null => {
  const nested =
    typeof tool.function === 'object' && tool.function !== null
      ? (tool.function as Record<string, unknown>)
      : {};

  const name = nested.name ?? tool.name;
  if (typeof name !== 'string' || name.length === 0) {
    return null;
  }

  const functionDef: Record<string, unknown> = { name };

  const description = nested.description ?? tool.description;
  if (description !== undefined) {
    functionDef.description = description;
  }

  const parameters = nested.parameters ?? tool.parameters;
  if (parameters !== undefined) {
    functionDef.parameters = parameters;
  }

  const strict = nested.strict ?? tool.strict;
  if (strict !== undefined) {
    functionDef.strict = strict;
  }

  return functionDef;
};

export const buildCustomToolDefinition = (
  tool: Record<string, unknown>,
): Record<string, unknown> | null => {
  const name = typeof tool.name === 'string' ? tool.name.trim() : '';

  if (!name) {
    return null;
  }

  const description =
    typeof tool.description === 'string' && tool.description.trim()
      ? tool.description
      : `Custom tool ${name}`;

  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        [CUSTOM_TOOL_INPUT_FIELD]: {
          type: 'string',
          description: CUSTOM_TOOL_INPUT_DESCRIPTION,
        },
      },
      required: [CUSTOM_TOOL_INPUT_FIELD],
    },
  };
};

export const buildToolSearchDefinition = (): Record<string, unknown> => {
  return {
    name: TOOL_SEARCH_PROXY_NAME,
    description:
      'Search and load Codex tools, plugins, connectors, and MCP namespaces for the current task.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query for tools or connectors to load.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of tool groups to return.',
        },
      },
      required: ['query'],
    },
  };
};

export const toSupportedChatTool = (
  tool: SupportedResponsesTool,
  namespace?: string,
): SupportedChatTool[] => {
  const toolType = typeof tool.type === 'string' ? tool.type : 'function';

  // Server-side search and fetch carry no function schema, so the generic
  // branch below drops them. Emit them as functions unconditionally and let the
  // route resolve the configured backend asynchronously. SearXNG needs local
  // configuration, while CodeBuddy search does not.
  //
  // The declared type is kept, not flattened: it is the only thing that
  // distinguishes a provider-executed tool from the client's own function, and
  // a client's own `web_search` must stay the client's to resolve.
  if (
    normalizeToolName(toolType).startsWith(
      normalizeToolName(WEB_SEARCH_TOOL_TYPE_PREFIX),
    )
  ) {
    const definition = buildWebSearchToolDefinition();

    return [
      {
        chatName: WEB_SEARCH_TOOL_NAME,
        declaration: tool as unknown as Record<string, unknown>,
        kind: 'function',
        originalName: WEB_SEARCH_TOOL_NAME,
        serverType: toolType,
        tool: definition,
      },
    ];
  }

  // Fetch needs no deployment-level configuration — the local backend is always
  // available and the CodeBuddy backend needs only a credential — so it is
  // advertised unconditionally and gated later by the enable toggle.
  if (
    normalizeToolName(toolType).startsWith(
      normalizeToolName(WEB_FETCH_TOOL_TYPE_PREFIX),
    )
  ) {
    const definition = buildWebFetchToolDefinition();

    return [
      {
        chatName: WEB_FETCH_TOOL_NAME,
        declaration: tool as unknown as Record<string, unknown>,
        kind: 'function',
        originalName: WEB_FETCH_TOOL_NAME,
        serverType: toolType,
        tool: definition,
      },
    ];
  }

  // Image generation has no chat-protocol equivalent, so the declaration is
  // rewritten as a function and the call is executed by the proxy. It is
  // advertised only on the chat path: the responses passthrough hands the
  // native declaration straight to the upstream, which supports it.
  if (toolType === IMAGE_GENERATION_TOOL_TYPE) {
    return [
      {
        chatName: IMAGE_GENERATION_CHAT_TOOL_NAME,
        kind: 'function' as const,
        originalName: IMAGE_GENERATION_TOOL_TYPE,
        tool: buildImageGenerationChatTool(),
      },
    ];
  }

  if (toolType === 'namespace') {
    const namespaceName = typeof tool.name === 'string' ? tool.name.trim() : '';
    const children = (
      Array.isArray(tool.tools)
        ? tool.tools
        : Array.isArray(tool.children)
          ? tool.children
          : []
    ).filter((item): item is SupportedResponsesTool => {
      return Boolean(item && typeof item === 'object');
    });

    if (!namespaceName || !children.length) {
      return [];
    }

    return children.flatMap((child) =>
      toSupportedChatTool(child, namespaceName),
    );
  }

  if (toolType === 'tool_search') {
    const definition = buildToolSearchDefinition();
    return [
      {
        chatName: TOOL_SEARCH_PROXY_NAME,
        kind: 'tool_search',
        originalName: TOOL_SEARCH_PROXY_NAME,
        tool: definition,
      },
    ];
  }

  if (toolType === 'custom') {
    const definition = buildCustomToolDefinition(tool);

    if (!definition || typeof definition.name !== 'string') {
      return [];
    }

    const chatName = namespace
      ? flattenNamespaceToolName(namespace, definition.name)
      : definition.name;
    return [
      {
        chatName,
        kind: 'custom',
        namespace,
        originalName: definition.name,
        tool: { ...definition, name: chatName },
      },
    ];
  }

  const functionDef = extractFunctionDefinition(tool);

  if (!functionDef || typeof functionDef.name !== 'string') {
    return [];
  }

  const originalName = functionDef.name;
  const chatName = namespace
    ? flattenNamespaceToolName(namespace, originalName)
    : toolType === 'mcp' &&
        typeof tool.server_label === 'string' &&
        tool.server_label.trim()
      ? flattenNamespaceToolName(tool.server_label.trim(), originalName)
      : originalName;

  return [
    {
      chatName,
      kind: toolType === 'mcp' ? 'mcp' : 'function',
      namespace:
        namespace ||
        (typeof tool.server_label === 'string' ? tool.server_label : undefined),
      originalName,
      serverLabel:
        toolType === 'mcp' && typeof tool.server_label === 'string'
          ? tool.server_label
          : undefined,
      tool: {
        ...functionDef,
        name: chatName,
      },
    },
  ];
};

/**
 * True when the client declared an `image_generation` tool. Gating on this
 * keeps the ordinary path free of an extra upstream round trip.
 */
export const hasImageGenerationTool = (
  tools: ResponsesRequestBody['tools'],
): boolean => {
  return Boolean(
    tools?.some(
      (tool) =>
        typeof tool?.type === 'string' &&
        tool.type.toLowerCase().replaceAll('-', '_') ===
          IMAGE_GENERATION_TOOL_TYPE,
    ),
  );
};

export const getSupportedChatTools = (
  tools: ResponsesRequestBody['tools'],
): SupportedChatTool[] => {
  if (!tools?.length) {
    return [];
  }

  return tools.flatMap((tool) => toSupportedChatTool(tool));
};

export const findSupportedToolByName = (
  tools: ResponsesRequestBody['tools'],
  name: string,
): SupportedChatTool | null => {
  if (!tools?.length || !name) {
    return null;
  }

  const supported = getSupportedChatTools(tools);
  return (
    supported.find((tool) => tool.chatName === name) ??
    supported.find((tool) => tool.originalName === name) ??
    null
  );
};

export const hasSupportedLongerToolNamePrefix = (
  tools: ResponsesRequestBody['tools'],
  prefix: string,
): boolean => {
  if (!tools?.length || !prefix) {
    return false;
  }

  return getSupportedChatTools(tools).some((tool) => {
    const name = tool.chatName;
    return (
      typeof name === 'string' &&
      name.length > prefix.length &&
      name.startsWith(prefix)
    );
  });
};

/** Convert the Chat JSON envelope back to the typed Responses tool payload. */
export const parseToolArgumentObject = (
  argumentsText: string,
): Record<string, unknown> => {
  const parsed = asRecord(JSON.parse(argumentsText));
  if (!parsed) throw new Error('Tool arguments must be a JSON object');
  return parsed;
};

export const decodeCustomToolInput = (argumentsText: string): string => {
  const value = parseToolArgumentObject(argumentsText)[CUSTOM_TOOL_INPUT_FIELD];
  if (typeof value !== 'string')
    throw new Error('Custom tool arguments must contain a string input');
  return value;
};

export const buildResponsesToolCallOutputItem = (
  tools: ResponsesRequestBody['tools'],
  toolCall: {
    arguments: string;
    callId: string;
    id: string;
    name: string;
    status: 'completed' | 'in_progress';
  },
): Record<string, unknown> => {
  const originalTool = findSupportedToolByName(tools, toolCall.name);
  if (originalTool?.kind === 'custom') {
    return {
      id: toolCall.id.replace(/^fc_/, 'ctc_'),
      type: 'custom_tool_call',
      call_id: toolCall.callId,
      name: originalTool.originalName,
      ...(originalTool.namespace ? { namespace: originalTool.namespace } : {}),
      input:
        toolCall.status === 'in_progress'
          ? ''
          : decodeCustomToolInput(toolCall.arguments),
      status: toolCall.status,
    };
  }

  if (originalTool?.kind === 'tool_search') {
    return {
      id: toolCall.id.replace(/^fc_/, 'tsc_'),
      type: 'tool_search_call',
      call_id: toolCall.callId,
      execution: 'client',
      arguments:
        toolCall.status === 'in_progress'
          ? {}
          : parseToolArgumentObject(toolCall.arguments),
      status: toolCall.status,
    };
  }

  const itemType = originalTool?.kind === 'mcp' ? 'mcp_call' : 'function_call';
  const item: Record<string, unknown> = {
    id: toolCall.id,
    type: itemType,
    call_id: toolCall.callId,
    name: originalTool?.originalName ?? toolCall.name ?? 'function',
    arguments: toolCall.arguments,
    status: toolCall.status,
  };

  if (originalTool?.kind === 'mcp' && originalTool.serverLabel) {
    item.server_label = originalTool.serverLabel;
  }

  if (originalTool?.kind === 'function' && originalTool.namespace) {
    item.namespace = originalTool.namespace;
  }

  return item;
};

export const getResponsesToolCallArgumentDeltaEventType = (
  tools: ResponsesRequestBody['tools'],
  name: string,
):
  | 'response.function_call_arguments.delta'
  | 'response.mcp_call_arguments.delta' => {
  return findSupportedToolByName(tools, name)?.kind === 'mcp'
    ? 'response.mcp_call_arguments.delta'
    : 'response.function_call_arguments.delta';
};

export const translateResponsesToolsToChat = (
  tools: ResponsesRequestBody['tools'],
): unknown[] | undefined => {
  if (!tools?.length) {
    return undefined;
  }

  const supported = getSupportedChatTools(tools);
  if (!supported.length) {
    return undefined;
  }

  return supported.map((tool) => {
    if (!tool.serverType) {
      // An ordinary function, which upstream understands as it stands.
      return { type: 'function', function: tool.tool };
    }

    // A provider-executed declaration keeps its declared type — the only thing
    // that tells it apart from the client's own function of the same name — and
    // carries the rest of what the client declared (`max_uses`,
    // `allowed_domains`, …), which the turn reads before it rewrites the shape.
    return {
      ...(tool.declaration ?? {}),
      type: tool.serverType,
      function: tool.tool,
    };
  });
};

/**
 * The function a hosted-tool `tool_choice` has to name.
 *
 * The choice repeats the declared type — `web_search_preview` — and that is a
 * shape upstream has never seen: the declaration was rewritten into an ordinary
 * function on its way out. Naming the injected function is what lets the pin do
 * its job, which is to make the model emit a query instead of answering from
 * memory.
 */
const SERVER_TOOL_CHOICE_NAMES: Record<ServerToolKind, string> = {
  web_fetch: WEB_FETCH_TOOL_NAME,
  web_search: WEB_SEARCH_TOOL_NAME,
};

/**
 * Image generation is executed by its own loop, never by the server-tool turn,
 * so it is deliberately outside the classifier's vocabulary — widening that
 * would have the turn claim a call it cannot run. It is still a tool this
 * adapter serves, so it gets a branch of its own everywhere one is needed.
 */
const isImageGenerationToolChoice = (
  choice: Record<string, unknown>,
): boolean => choice.type === IMAGE_GENERATION_TOOL_TYPE;

/**
 * A pin on a hosted type the request declared but this adapter withdraws.
 *
 * `getSupportedChatTools` drops a hosted declaration with no implementation
 * here, so the tool never reaches upstream — and a pin naming it would be a
 * choice with nothing behind it, which an upstream that validates the two
 * together rejects. Serving the request without the tool is the honest
 * degradation: the model answers from memory, which is what
 * `reconcileToolChoice` already arranges for a server tool with no backend.
 */
const isWithdrawnToolChoice = (
  tools: ResponsesRequestBody['tools'],
  toolChoice: unknown,
): boolean => {
  if (typeof toolChoice !== 'object' || toolChoice === null) {
    return false;
  }

  const choice = toolChoice as Record<string, unknown>;
  const type = typeof choice.type === 'string' ? choice.type : '';

  // Every other shape has a branch of its own, and none of them is a
  // withdrawal: a function is pinned by name, and a hosted tool this adapter
  // serves is translated rather than dropped.
  if (
    !type ||
    type === 'function' ||
    typeof choice.name === 'string' ||
    isImageGenerationToolChoice(choice) ||
    classifyServerToolDeclaration(choice) !== null
  ) {
    return false;
  }

  return Boolean(
    tools?.some((tool) => typeof tool?.type === 'string' && tool.type === type),
  );
};

export const translateResponsesToolChoiceToChat = (
  toolChoice: unknown,
): unknown => {
  if (typeof toolChoice !== 'object' || toolChoice === null) {
    return toolChoice;
  }

  const choice = toolChoice as Record<string, unknown>;

  if (
    choice.type === 'function' &&
    choice.function &&
    typeof choice.function === 'object'
  ) {
    return toolChoice;
  }

  if (
    (choice.type === 'auto' ||
      choice.type === 'none' ||
      choice.type === 'required') &&
    typeof choice.type === 'string'
  ) {
    return choice.type;
  }

  // A hosted-tool choice names the same declaration the tools array carries
  // under its own type, so classification recognises it. Upstream only ever
  // sees the function the proxy injected, and a pin left as
  // `web_search_preview` is a shape it has never heard of.
  const serverToolKind = classifyServerToolDeclaration(choice);

  if (serverToolKind) {
    return {
      type: 'function',
      function: { name: SERVER_TOOL_CHOICE_NAMES[serverToolKind] },
    };
  }

  // The image tool is rewritten into a function on its way out too, so its pin
  // has to name that function for the same reason a search pin does: upstream
  // has never heard of `image_generation` as a tool type.
  if (isImageGenerationToolChoice(choice)) {
    return {
      type: 'function',
      function: { name: IMAGE_GENERATION_CHAT_TOOL_NAME },
    };
  }

  // Responses API selects a function by name:
  // {type: 'function', name: 'fn'} -> chat schema {type: 'function', function: {name: 'fn'}}
  if (typeof choice.name === 'string') {
    return {
      type: 'function',
      function: { name: choice.name },
    };
  }

  return toolChoice;
};

export const translateResponsesToolChoiceToChatWithTools = (
  tools: ResponsesRequestBody['tools'],
  toolChoice: unknown,
): unknown => {
  // A withdrawn declaration is not on offer upstream, so its pin goes rather
  // than being sent as a type upstream has never heard of.
  if (isWithdrawnToolChoice(tools, toolChoice)) {
    return undefined;
  }

  const translated = translateResponsesToolChoiceToChat(toolChoice);

  if (typeof translated !== 'object' || translated === null) {
    return translated;
  }

  const choice = translated as Record<string, unknown>;

  if (
    choice.type === 'function' &&
    typeof choice.function === 'object' &&
    choice.function !== null
  ) {
    const functionChoice = choice.function as Record<string, unknown>;
    if (typeof functionChoice.name === 'string') {
      return {
        ...choice,
        function: {
          ...functionChoice,
          name: resolveChatToolName(tools, functionChoice.name),
        },
      };
    }
  }

  return translated;
};

export const getNamedToolChoice = (toolChoice: unknown): string | null => {
  if (typeof toolChoice !== 'object' || toolChoice === null) {
    return null;
  }

  const choice = toolChoice as Record<string, unknown>;

  if (typeof choice.name === 'string' && choice.name.length > 0) {
    return choice.name;
  }

  if (
    choice.type === 'function' &&
    typeof choice.function === 'object' &&
    choice.function !== null &&
    typeof (choice.function as Record<string, unknown>).name === 'string'
  ) {
    return (choice.function as Record<string, string>).name;
  }

  return null;
};

export const getResponsesCompatibilityError = (
  tools: ResponsesRequestBody['tools'],
  toolChoice: unknown,
): Response | null => {
  const supportedTools = getSupportedChatTools(tools);

  if (toolChoice === 'required' && supportedTools.length === 0) {
    return createErrorResponse(
      400,
      'tool_choice=required requires at least one supported tool for this /v1/responses adapter',
    );
  }

  if (typeof toolChoice === 'object' && toolChoice !== null) {
    const choice = toolChoice as Record<string, unknown>;
    const isPretranslatedFunctionChoice =
      choice.type === 'function' &&
      typeof choice.function === 'object' &&
      choice.function !== null;
    const isSimpleChoiceType =
      choice.type === 'auto' ||
      choice.type === 'none' ||
      choice.type === 'required';
    const isNamedFunctionLikeChoice = typeof choice.name === 'string';
    // A hosted tool is pinned by its declared type — the same vocabulary the
    // tools array uses, so the classifier recognises it. Rejecting it here
    // 400s a request this adapter can serve; the choice is rewritten below.
    // Three cases, and none of them is a client error: search and fetch name
    // the injected function, image generation names its own, and a type no
    // implementation here serves is dropped rather than pinned to a tool
    // upstream is never offered.
    const isHostedToolChoice =
      classifyServerToolDeclaration(choice) !== null ||
      isImageGenerationToolChoice(choice) ||
      isWithdrawnToolChoice(tools, choice);

    if (
      !isPretranslatedFunctionChoice &&
      !isSimpleChoiceType &&
      !isNamedFunctionLikeChoice &&
      !isHostedToolChoice
    ) {
      return createErrorResponse(
        400,
        'Unsupported Responses tool_choice for this /v1/responses adapter',
      );
    }

    if (choice.type === 'required' && supportedTools.length === 0) {
      return createErrorResponse(
        400,
        'tool_choice=required requires at least one supported tool for this /v1/responses adapter',
      );
    }
  }

  const namedToolChoice = getNamedToolChoice(toolChoice);
  if (namedToolChoice) {
    const supportedNames = new Set(
      supportedTools
        .map((tool) => tool.originalName)
        .filter((name): name is string => typeof name === 'string'),
    );

    if (!supportedNames.has(namedToolChoice)) {
      return createErrorResponse(
        400,
        'tool_choice references a tool that is not available to this /v1/responses adapter',
      );
    }
  }

  return null;
};

export const resolveChatToolName = (
  tools: ResponsesRequestBody['tools'],
  name: string,
): string => {
  return findSupportedToolByName(tools, name)?.chatName ?? name;
};

export const normalizeTranscriptMessageToolNames = (
  transcript: TranscriptMessage[],
  tools: ResponsesRequestBody['tools'],
): TranscriptMessage[] => {
  return transcript.map((message) => {
    if (!message.tool_calls?.length) {
      return message;
    }

    return {
      ...message,
      tool_calls: message.tool_calls.map((toolCall) => ({
        ...toolCall,
        function: {
          ...toolCall.function,
          name: resolveChatToolName(tools, toolCall.function.name),
        },
      })),
    };
  });
};
