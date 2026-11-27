import { createServer, type Server } from 'node:http';
import { afterEach, expect, it } from 'vitest';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import { requireDshLocalBase, startBotAgentDshLocalGateway } from '../src/services/bot-agent-dsh-local-gateway.js';

const servers: Server[] = [];
const gateways: Awaited<ReturnType<typeof startBotAgentDshLocalGateway>>[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map(g => g.close()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
async function setup(delta: Record<string, unknown>) {
  let requests = 0;
  let input: unknown;
  const upstream = createServer(async (req, res) => {
    requests++;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'response', model: 'fixture', choices: [{ index: 0, delta, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  servers.push(upstream);
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address() as { port: number };
  const gateway = await startBotAgentDshLocalGateway({
    upstreamBaseUrl: `http://127.0.0.1:${address.port}/v1`, model: 'fixture', signal: AbortSignal.timeout(5000),
  });
  gateways.push(gateway);
  const body = { model: 'fixture', stream: true, messages: [{ role: 'user', content: 'synthetic task' }] };
  const call = (payload = {}, token = gateway.token) => loopbackFetch(gateway.baseUrl + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ ...body, ...payload }),
  });
  return { call, requestCount: () => requests, upstreamInput: () => input };
}

it('accepts only pinned literal loopback model endpoint', () => {
  for (const url of ['http://localhost:9000/v1', 'http://192.0.2.3:90/v1', 'http://127.0.0.1:9000/v1?x=1',
    'http://user@127.0.0.1:9000/v1', 'http://127.0.0.1:9000/v1/../v1']) {
    expect(() => requireDshLocalBase(url)).toThrow();
  }
  expect(requireDshLocalBase('http://127.0.0.1:9000/v1')).toBe('http://127.0.0.1:9000/v1');
});

it('requires the task token and forwards only one tool-free text inference', async () => {
  const { call, requestCount, upstreamInput } = await setup({ content: 'role evidence' });
  expect((await call({}, 'wrong')).status).toBe(401);
  expect((await call({ tools: [{ name: 'other' }] })).status).toBe(409);
  expect((await call({ model: 'other' })).status).toBe(409);
  expect((await call({ messages: [{ role: 'tool', content: 'untrusted result' }] })).status).toBe(409);
  expect(requestCount()).toBe(0);
  const good = await call({ arbitrary: true, metadata: { custom: 'drop' } });
  expect(good.status).toBe(200);
  expect(await good.text()).toContain('role evidence');
  expect(upstreamInput()).toEqual({ model: 'fixture', messages: [{ role: 'user', content: 'synthetic task' }],
    stream: true, n: 1, max_tokens: 512, temperature: 0 });
  expect((await call()).status).toBe(409);
  expect(requestCount()).toBe(1);
});

it('does not relay a tool request or partial response to the DSH executor', async () => {
  const { call } = await setup({ content: 'not sent', tool_calls: [{ id: 'fixture-tool' }] });
  const reply = await call();
  expect(reply.status).toBe(502);
  expect(await reply.text()).not.toMatch(/not sent|fixture-tool/);
});
