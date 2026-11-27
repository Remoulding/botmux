/**
 * DSH's normal SDK and TUI sessions are not eligible for model-only Bot-team
 * review. Prefer a typed, actionable rejection to silently starting a coding
 * agent with tools or falling back to a different provider.
 *
 * The upstream SDK server initializes with serverInfo only, then
 * session/prompt obtains/creates an Agent and enqueues the turn immediately:
 * https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/server/src/server.ts
 * Even sdk-minimal includes a persistent shell and image reader:
 * https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/sdk-minimal/README.md
 */
export const DSH_TOOL_FREE_REVIEW_UNVERIFIED = 'dsh_tool_free_review_unverified';

export type DshReviewDiagnostic = Readonly<{
  supported: false;
  code: typeof DSH_TOOL_FREE_REVIEW_UNVERIFIED;
  reason: 'no_attestation' | 'stock_sdk_identity_only' | 'unrecognized_sdk_reply';
}>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Call locally, before resolving any credentials, constructing a child process,
 * or sending input. `initializeReply` is diagnostic only: self-reported
 * capabilities (including an empty tool list) cannot authorize this path.
 * Future support needs a separately trusted composition or other enforced
 * tool-free runtime, not a new flag in this SDK handshake.
 */
export function dshReviewCapability(initializeReply?: unknown): DshReviewDiagnostic {
  if (initializeReply === undefined) {
    return { supported: false, code: DSH_TOOL_FREE_REVIEW_UNVERIFIED, reason: 'no_attestation' };
  }
  if (object(initializeReply) && object(initializeReply.serverInfo)
      && initializeReply.serverInfo.name === 'deepseek-harness-sdk-runtime'
      && typeof initializeReply.serverInfo.version === 'string' && initializeReply.serverInfo.version) {
    return { supported: false, code: DSH_TOOL_FREE_REVIEW_UNVERIFIED, reason: 'stock_sdk_identity_only' };
  }
  return { supported: false, code: DSH_TOOL_FREE_REVIEW_UNVERIFIED, reason: 'unrecognized_sdk_reply' };
}
