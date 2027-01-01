/**
 * Keenable backend.
 *
 * A web search API for agents. Each hit comes back with a title, a URL and a
 * snippet. Needs an API key, and runs only when a deployment selects it.
 */

import {
  asRecords,
  asSearchResult,
  createJsonSearchProvider,
} from './json-search';
import type { WebSearchProvider, WebSearchResult } from '../types';

const ENDPOINT = 'https://api.keenable.ai/v1/search';

export const createKeenableProvider = ({
  apiKey,
  maxResults,
  timeoutMs,
}: {
  apiKey: string;
  maxResults?: number;
  timeoutMs?: number;
}): WebSearchProvider => {
  return createJsonSearchProvider({
    buildRequest: (query, limit) => ({
      init: {
        body: JSON.stringify({
          max_results: limit,
          query,
        }),
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-API-Key': apiKey,
        },
        method: 'POST',
      },
      url: ENDPOINT,
    }),
    extractResults: (payload): WebSearchResult[] =>
      asRecords(payload.results).map((item) =>
        asSearchResult({
          content: item.snippet,
          title: item.title,
          url: item.url,
        }),
      ),
    id: 'keenable',
    label: 'Keenable',
    maxResults,
    timeoutMs,
  });
};
