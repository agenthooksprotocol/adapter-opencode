// The AHP client: one per plugin instance, for either OpenCode flavour. OpenCode
// runs plugins in-process on Bun with its whole runtime, so the SDK's own fetch,
// stdio and environment access apply: nothing here is shimmed.
import {
  Hooks,
  type AuthContext,
  type AuthProviderResolver,
  type ClientAuthOptions,
  type HostCapabilities,
} from "agenthooksprotocol/client";
import type { Environment } from "./config.js";
import { createAuthProvider } from "./oauth.js";

export const SOURCE = "urn:opencode:opencode";
export const EXTENSION = "ai.opencode";
export const MAX_CONTINUATIONS = 8;

const contentCategories = ["text", "reasoning", "instructions", "attachment", "summary", "system", "tool_call", "tool_result"];

export interface CreateHooksOptions {
  /** Explicit MCP-compatible `OAuthClientProvider` or per-endpoint resolver.
   * Defaults to `createAuthProvider(registration, ...)` when omitted. */
  authProvider?: AuthProviderResolver;
  /** Optional SDK client auth options (secret resolvers, static bearer fallback). */
  auth?: ClientAuthOptions;
  /** Host environment used for default OAuth store path and `clientSecretEnv` lookup. */
  environment?: Environment;
  /** Override path for the `0600` OAuth token/client persistence file. */
  oauthStorePath?: string;
  /** Loopback or custom redirect URI for interactive OAuth flows. */
  redirectUrl?: string | URL;
  /** Called when an interactive OAuth backend requires browser authorization. */
  onRedirect?: (authorizationUrl: URL, context: AuthContext) => void | Promise<void>;
  /** Optional custom fetch override. */
  fetch?: typeof globalThis.fetch;
}

export function createHooks(
  registration: { protocolVersion: "draft"; hooks: Record<string, unknown>[] },
  version: string,
  capabilities: HostCapabilities,
  gaps: { path: string; reason: string }[],
  options: CreateHooksOptions = {},
): Hooks {
  const authProvider = options.authProvider
    ?? options.auth?.authProvider
    ?? createAuthProvider(registration, {
      environment: options.environment,
      storePath: options.oauthStorePath,
      redirectUrl: options.redirectUrl,
      onRedirect: options.onRedirect,
      resolveEnvironmentVariable: options.auth?.resolveEnvironmentVariable,
      resolveCredentialReference: options.auth?.resolveCredentialReference,
    });
  return new Hooks(registration, {
    source: SOURCE,
    harness: { name: "opencode", version },
    capabilities,
    authProvider,
    ...(options.auth ? { auth: options.auth } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    manifestMetadata: {
      authentication: ["bearer", "oauth"],
      contentCategories,
      correlationIdentityFields: ["session.id", "turn.id", "call.id", "parentEventId", "session.agent.id"],
      gaps,
      limits: { maxContinuations: MAX_CONTINUATIONS },
      managedPolicy: { disableable: true, scopes: ["user", "project"] },
      toolPaths: ["native", "mcp"],
      transports: ["http", "stdio"],
    },
  });
}
