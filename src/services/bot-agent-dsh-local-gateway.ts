import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { loopbackFetch } from '../core/loopback-fetch.js';
import { isObject } from './constrained-invocation/contract.js';

const MAX_REQUEST = 128 * 1024;
const MAX_RESPONSE = 512 * 1024;

export function requireDshLocalBase(raw: string): string {
  // Keep it literal, HTTP only, no credentials, path traversal, DNS or redirects.
  const url = new URL(raw);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.pathname !== '/v1' || url.username || url.password || url.search || url.hash
      || raw !== `http://127.0.0.1:${url.port}/v1`) throw new Error('dsh_local_endpoint_required');
  return url.href;
}

function messageIsText(raw: unknown): boolean {
  if (!isObject(raw) || !['system', 'developer', 'user', 'assistant'].includes(raw.role)
      || raw.tool_calls != null || raw.function_call != null) return false;
  return typeof raw.content === 'string' || (Array.isArray(raw.content) &&
    raw.content.every(part => isObject(part) && part.type === 'text' && typeof part.text === 'string'));
}

function validateSse(text: string): string {
  let done = false;
  let sawText = false;
  const sanitized: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith(':')) continue;
    if (!line.startsWith('data:') || done) throw new Error('dsh_local_invalid_sse');
    const data = line.slice(5).trim();
    if (data === '[DONE]') { done = true; sanitized.push('data: [DONE]\n\n'); continue; }
    const item: unknown = JSON.parse(data);
    if (!isObject(item) || !Array.isArray(item.choices) || item.choices.length > 1) throw new Error('dsh_local_invalid_sse');
    const choices = item.choices.map((choice: unknown) => {
      if (!isObject(choice) || !isObject(choice.delta) || choice.delta.tool_calls != null
          || choice.delta.function_call != null || ![null, 'stop', 'length'].includes(choice.finish_reason)
          || (choice.delta.content != null && typeof choice.delta.content !== 'string')) {
        throw new Error('dsh_local_tool_response_forbidden');
      }
      if (choice.delta.content) sawText = true;
      return { index: 0, finish_reason: choice.finish_reason,
        delta: { ...(choice.delta.role === 'assistant' ? { role: 'assistant' } : {}),
          ...(typeof choice.delta.content === 'string' ? { content: choice.delta.content } : {}) } };
    });
    sanitized.push('data: ' + JSON.stringify({ id: String(item.id ?? 'local'), model: String(item.model ?? ''),
      object: 'chat.completion.chunk', created: Date.now() / 1000 | 0, choices }) + '\n\n');
  }
  if (!done || !sawText) throw new Error('dsh_local_incomplete_response');
  return sanitized.join('');
}

async function boundedResponse(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('dsh_local_empty_response');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > MAX_RESPONSE) throw new Error('dsh_local_response_too_large');
      chunks.push(next.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { await reader.cancel().catch(() => {}); }
}

function reject(res: ServerResponse, status: number, code: string) {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: code, type: code } }));
}

/** Per-invocation loopback proxy. It is not a general API proxy. Fail closed
 * before model dispatch on tools, and reject model tool calls before relaying.
 */
export async function startBotAgentDshLocalGateway(options: {
  upstreamBaseUrl: string; model: string; signal: AbortSignal;
}): Promise<{ baseUrl: string; token: string; close: () => Promise<void> }> {
  const upstream = requireDshLocalBase(options.upstreamBaseUrl) + '/chat/completions';
  const key = randomBytes(32).toString('base64url');
  const expected = Buffer.from('Bearer ' + key);
  const shutdown = new AbortController();
  const signal = AbortSignal.any([options.signal, shutdown.signal]);
  let inFlight = false;
  let accepted = false;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const auth = typeof req.headers.authorization === 'string' ? Buffer.from(req.headers.authorization) : Buffer.alloc(0);
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reject(res, 401, 'dsh_gateway_token_required');
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return reject(res, 404, 'dsh_gateway_route_denied');
    if (inFlight || accepted) return reject(res, 409, 'dsh_gateway_one_request_only');
    inFlight = true;
    const gone = new AbortController();
    res.once('close', () => { if (!res.writableEnded) gone.abort(); });
    const requestSignal = AbortSignal.any([signal, gone.signal]);
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const raw of req) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        length += chunk.length;
        if (length > MAX_REQUEST) throw new Error('dsh_local_request_too_large');
        chunks.push(chunk);
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!isObject(body) || body.model !== options.model || body.stream !== true
          || !Array.isArray(body.messages) || !body.messages.length || !body.messages.every(messageIsText)
          || (body.tools != null && (!Array.isArray(body.tools) || body.tools.length))
          || (body.functions != null && (!Array.isArray(body.functions) || body.functions.length))
          || (body.tool_choice != null && body.tool_choice !== 'none') || body.function_call != null) {
        return reject(res, 409, 'dsh_gateway_non_text_request');
      }
      accepted = true;
      const reply = await loopbackFetch(upstream, {
        method: 'POST', signal: requestSignal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: options.model, messages: body.messages.map((m: { role: string; content: unknown }) => ({
            role: m.role, content: m.content,
          })), stream: true, n: 1, max_tokens: 512, temperature: 0,
        }),
      });
      if (!reply.ok || !reply.headers.get('content-type')?.includes('text/event-stream')) {
        await reply.body?.cancel();
        return reject(res, 502, 'dsh_local_model_refused');
      }
      const stream = validateSse(await boundedResponse(reply));
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.end(stream);
    } catch {
      return reject(res, 502, 'dsh_local_protocol_failed');
    } finally { inFlight = false; }
  }
  const server = createServer((req, res) => { void handle(req, res); });
  server.requestTimeout = 95_000;
  try {
    await new Promise<void>((resolve, rejectStart) => {
      server.once('error', rejectStart);
      server.listen(0, '127.0.0.1', resolve);
    });
    const bound = server.address();
    if (!bound || typeof bound === 'string') throw new Error('dsh_loopback_bind_failed');
    const close = async () => {
      shutdown.abort();
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    };
    return { baseUrl: `http://127.0.0.1:${bound.port}/v1`, token: key, close };
  } catch (e) { server.close(); throw e; }
}
