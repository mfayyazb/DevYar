import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { auth, response } from '../api/routes.ts';
import type { Env } from '../config.ts';
import type { Store } from '../db/store.ts';
import { isCategory, kindInputs } from '../core/model.ts';
import { categoryLabels, runtimeEnv } from '../core/runtime-settings.ts';
import { isShared, listTopics, search, sharedView } from '../core/search.ts';

const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const recentLimit = z.number().int().min(1).max(50).optional();

export async function mcp(request: Request, env: Env, store: Store) {
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return response({ error: 'Invalid origin' }, 403);
  if (!await auth(request, env.API_READ_TOKEN)) return response({ error: 'Unauthorized' }, 401);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const server = new McpServer({ name: 'devyar', version: '1.0.0' });
  const readOnlyHint = { readOnlyHint: true };
  server.registerTool('search_resources', {
    description: 'Find approved shared DevYar resources. Search Persian or English with optional filters.',
    annotations: readOnlyHint,
    inputSchema: { query: z.string().max(300).optional(), category: z.string().refine(isCategory).optional(),
      category_scope: z.enum(['primary','related']).optional(), kind: z.enum(kindInputs).optional(),
    topics: z.array(z.string().max(48)).max(20).optional(), has_repository: z.boolean().optional(),
    has_website: z.boolean().optional(), limit: recentLimit },
  }, async (args) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(args)) if (value !== undefined) params.set(key, String(value));
    return result(await search(store, params));
  });
  server.registerTool('get_resource', {
    description: 'Read an approved shared DevYar resource with its original conversation and links.',
    annotations: readOnlyHint, inputSchema: { id: z.string().uuid() },
  }, async ({ id }) => {
    const resource = await store.resource(id);
    if (!resource || !isShared(resource)) return { ...result({ error: 'Resource not found' }), isError: true };
    return result(sharedView(resource));
  });
  server.registerTool('list_categories', { description: 'List DevYar categories.', annotations: readOnlyHint },
    async () => result(categoryLabels(await runtimeEnv(env))));
  server.registerTool('list_topics', { description: 'List topics in the shared library.', annotations: readOnlyHint },
    async () => result(await listTopics(store)));
  server.registerTool('list_recent_resources', {
    description: 'List recently saved approved shared resources.', annotations: readOnlyHint, inputSchema: { limit: recentLimit },
  }, async ({ limit }) => result(await search(store, new URLSearchParams({ limit: String(limit ?? 10), sort: 'recent' }))));
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true, maxRequestBodySize: 24000, sessionIdGenerator: undefined,
  });
  await server.connect(transport);
  try { return await transport.handleRequest(request); } finally { await server.close(); }
}
