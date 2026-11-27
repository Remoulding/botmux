import { describe, expect, it, vi } from 'vitest';
import { dshReviewCapability } from '../src/services/bot-agent-dsh-review.js';

const stockResponse = {
  jsonrpc: '2.0',
  id: 1,
  result: { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } },
};

describe('DSH Bot-team review capability', () => {
  it('rejects locally without starting DSH when no proof is available', () => {
    expect(dshReviewCapability()).toEqual({
      supported: false, code: 'dsh_tool_free_review_unverified', reason: 'no_attestation',
    });
  });

  it('does not let stock SDK initialize output authorize session/prompt', async () => {
    const request = vi.fn(async (_method: string, _params: unknown) =>
      JSON.parse(JSON.stringify(stockResponse)).result as unknown);
    const initialized = await request('initialize', { cwd: '/fixture', provider: 'fixture', model: 'fixture' });
    const capability = dshReviewCapability(initialized);
    if (capability.supported) await request('session/prompt', { contentBlocks: [{ type: 'text', text: 'sentinel' }] });
    expect(capability).toEqual({
      supported: false, code: 'dsh_tool_free_review_unverified', reason: 'stock_sdk_identity_only',
    });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize']);
  });

  it('does not trust unknown, malformed or self-described tool-free replies', () => {
    const inputs = [null, [], 'ready', { serverInfo: {} }, {
      ...stockResponse.result,
      capabilities: { toolFree: true, tools: [] },
    }];
    for (const input of inputs) expect(dshReviewCapability(input)).toMatchObject({
      supported: false, code: 'dsh_tool_free_review_unverified',
    });
  });
});
