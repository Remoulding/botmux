import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { runBotAgentDshLocalReview, validateBotAgentDshBrokerUrl } from '../src/services/bot-agent-dsh-local-runtime.js';

describe('local DSH model-only broker boundary', () => {
  it('accepts only a literal IPv4 loopback broker, no redirectable URL syntax', () => {
    expect(validateBotAgentDshBrokerUrl('http://127.0.0.1:8080/v1')).toBe('http://127.0.0.1:8080/v1');
    for (const url of ['http://localhost:8080/v1', 'http://127.0.0.1.example.org:8080/v1',
      'http://localhost@127.0.0.1:8080/v1', 'http://127.0.0.1:8080/v1?next=other',
      'https://127.0.0.1:8080/v1', 'http://127.0.0.1:99999/v1', 'http://127.1:8080/v1']) {
      expect(() => validateBotAgentDshBrokerUrl(url)).toThrow('dsh_invalid_local_broker');
    }
  });

  const modulesDir = process.env.BOTMUX_TEST_DSH_MODULES;
  const nodeExecutable = process.env.BOTMUX_TEST_DSH_NODE;
  it.skipIf(!modulesDir || !nodeExecutable)('runs the pinned official SDK against a tool-free synthetic broker', async () => {
    const seen: Array<{ url?: string; auth?: string; body: any }> = [];
    const server = createServer((req, res) => {
      let text = '';
      req.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => {
        if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
        const body = JSON.parse(text);
        seen.push({ url: req.url, auth: req.headers.authorization, body });
        if (req.headers.authorization !== 'Bearer test_only_token' || (body.tools?.length ?? 0) !== 0) {
          res.writeHead(403).end(); return;
        }
        const base = { id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const choice of [
          { index: 0, delta: { role: 'assistant', content: '审核结果：测试通过。' }, finish_reason: null },
          { index: 0, delta: {}, finish_reason: 'stop' },
        ]) res.write('data: ' + JSON.stringify({ ...base, choices: [choice] }) + '\n\n');
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
      const reply = await runBotAgentDshLocalReview({
        modulesDir: modulesDir!, nodeExecutable: nodeExecutable!, brokerUrl: url,
        brokerToken: 'test_only_token', model: 'fixture-model', role: 'reviewer',
        task: 'Compare two synthetic strings.', signal: new AbortController().signal, deadlineMs: 12_000,
      });
      expect(reply).toBe('审核结果：测试通过。');
      expect(seen).toHaveLength(1);
      expect(seen[0].body.model).toBe('fixture-model');
      expect(JSON.stringify(seen[0].body.messages)).toContain('Compare two synthetic strings.');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 16_000);
  it.skipIf(!modulesDir || !nodeExecutable)('terminates the SDK before acknowledging cancellation', async () => {
    let requestObserved!: () => void;
    const observed = new Promise<void>(resolve => { requestObserved = resolve; });
    let disconnected!: () => void;
    const connectionClosed = new Promise<void>(resolve => { disconnected = resolve; });
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.flushHeaders();
        res.once('close', disconnected);
        requestObserved();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const controller = new AbortController();
    try {
      const wait = runBotAgentDshLocalReview({
        modulesDir: modulesDir!, nodeExecutable: nodeExecutable!,
        brokerUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
        brokerToken: 'test_only_token', model: 'fixture-model', role: 'reviewer',
        task: 'Review synthetic input.', signal: controller.signal, deadlineMs: 12_000,
      });
      const failure = wait.then(() => null, error => error);
      await Promise.race([observed, failure.then(error => { throw error ?? new Error('no request observed'); })]);
      controller.abort();
      expect(await failure).toMatchObject({ code: 'dsh_review_aborted' });
      await connectionClosed;
    } finally {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 16_000);
});
