// MCP-aligned OAuth 2.1 support for the OpenCode adapter:
// - `FileOAuthClientProvider`: `OAuthClientProvider` with `0600` JSON file persistence
// - `startLoopbackCallbackServer` & `authorizeInteractive`: ephemeral loopback login flow
// - `createAuthProvider`: per-backend `AuthProviderResolver` supporting `ClientCredentialsProvider`
//   for unattended `client_credentials` configs and `FileOAuthClientProvider` for interactive flows.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AuthContext, AuthProviderResolver, SecretResolver } from "agenthooksprotocol/client";
import {
  auth,
  ClientCredentialsProvider,
  OAuthError,
  type AuthResult,
  type FetchLike,
  type OAuthClientInformation,
  type OAuthClientInformationFull,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthTokens,
} from "agenthooksprotocol/oauth";
import type { Environment } from "./config.js";

const DEFAULT_CLIENT_NAME = "OpenCode AHP Adapter";
const DEFAULT_CALLBACK_PATH = "/callback";
const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

export interface StoredOAuthEntry {
  clientInformation?: OAuthClientInformationFull;
  tokens?: OAuthTokens;
  codeVerifier?: string;
}

type StoredOAuthFile = Record<string, StoredOAuthEntry>;

/** Default location for persisted OAuth tokens and dynamic client registrations. */
export function defaultOAuthStorePath(environment: Environment = process.env): string {
  if (environment.AHP_OAUTH_STORE_PATH) return environment.AHP_OAUTH_STORE_PATH;
  const home = environment.HOME;
  const configDir = environment.OPENCODE_CONFIG_DIR
    ?? (environment.XDG_CONFIG_HOME ? join(environment.XDG_CONFIG_HOME, "opencode") : home ? join(home, ".config/opencode") : tmpdir());
  return join(configDir, "ahp-oauth.json");
}

function readStore(filePath: string): StoredOAuthFile {
  if (!existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as StoredOAuthFile;
    }
  } catch {
    // Corrupted or unreadable store behaves as empty rather than crashing plugin startup.
  }
  return {};
}

function writeStore(filePath: string, data: StoredOAuthFile): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, filePath);
}

export interface FileOAuthClientProviderOptions {
  /** Key isolating this backend/server's persisted credentials in the store file. */
  key: string;
  /** Path to the `0600` JSON persistence file. Defaults to OpenCode's config directory. */
  storePath?: string;
  /** Loopback or custom redirect URI for interactive authorization_code + PKCE flows. */
  redirectUrl?: string | URL;
  /** Optional client metadata overrides (merged with OpenCode adapter defaults). */
  clientMetadata?: Partial<OAuthClientMetadata>;
  /** Optional Client ID Metadata Document URL (HTTPS with non-root path). */
  clientMetadataUrl?: string;
  /** Pre-configured static client credentials (used when no dynamically registered client is stored). */
  clientInformation?: OAuthClientInformation;
  /** Called when interactive authorization requires opening or displaying a URL. */
  onRedirect?: (authorizationUrl: URL) => void | Promise<void>;
}

/**
 * MCP-compatible `OAuthClientProvider` backed by a `0600` JSON file.
 * Persists `tokens`, dynamically registered `clientInformation`, and PKCE `codeVerifier`.
 */
export class FileOAuthClientProvider implements OAuthClientProvider {
  readonly #key: string;
  readonly #storePath: string;
  readonly #staticClientInfo: OAuthClientInformation | undefined;
  readonly #baseMetadata: Partial<OAuthClientMetadata>;
  readonly #onRedirect: ((authorizationUrl: URL) => void | Promise<void>) | undefined;
  #redirectUrl: string | undefined;
  #lastState: string | undefined;
  #lastAuthorizationUrl: URL | undefined;
  clientMetadataUrl: string | undefined;

  constructor(options: FileOAuthClientProviderOptions) {
    this.#key = options.key;
    this.#storePath = options.storePath ?? defaultOAuthStorePath();
    this.#redirectUrl = options.redirectUrl ? String(options.redirectUrl) : undefined;
    this.#staticClientInfo = options.clientInformation;
    this.#baseMetadata = options.clientMetadata ?? {};
    this.#onRedirect = options.onRedirect;
    this.clientMetadataUrl = options.clientMetadataUrl;
  }

  get storePath(): string {
    return this.#storePath;
  }

  get redirectUrl(): string | undefined {
    return this.#redirectUrl;
  }

  setRedirectUrl(url: string | URL | undefined): void {
    this.#redirectUrl = url ? String(url) : undefined;
  }

  get lastState(): string | undefined {
    return this.#lastState;
  }

  get lastAuthorizationUrl(): URL | undefined {
    return this.#lastAuthorizationUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    const redirectUris = this.#baseMetadata.redirect_uris
      ?? (this.#redirectUrl ? [this.#redirectUrl] : undefined);
    return {
      client_name: DEFAULT_CLIENT_NAME,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...this.#baseMetadata,
      ...(redirectUris ? { redirect_uris: redirectUris } : {}),
    };
  }

  state(): string {
    const value = randomBytes(16).toString("hex");
    this.#lastState = value;
    return value;
  }

  clientInformation(): OAuthClientInformation | undefined {
    const entry = readStore(this.#storePath)[this.#key];
    return entry?.clientInformation ?? this.#staticClientInfo;
  }

  saveClientInformation(clientInformation: OAuthClientInformationFull): void {
    const store = readStore(this.#storePath);
    store[this.#key] = { ...store[this.#key], clientInformation };
    writeStore(this.#storePath, store);
  }

  tokens(): OAuthTokens | undefined {
    return readStore(this.#storePath)[this.#key]?.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    const store = readStore(this.#storePath);
    store[this.#key] = { ...store[this.#key], tokens };
    writeStore(this.#storePath, store);
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    this.#lastAuthorizationUrl = authorizationUrl;
    await this.#onRedirect?.(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    const store = readStore(this.#storePath);
    store[this.#key] = { ...store[this.#key], codeVerifier };
    writeStore(this.#storePath, store);
  }

  codeVerifier(): string {
    const verifier = readStore(this.#storePath)[this.#key]?.codeVerifier;
    if (!verifier) throw new Error("No PKCE code verifier saved");
    return verifier;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier"): void {
    const store = readStore(this.#storePath);
    const entry = store[this.#key];
    if (!entry) return;
    if (scope === "all" || scope === "tokens") delete entry.tokens;
    if (scope === "all" || scope === "client") delete entry.clientInformation;
    if (scope === "all" || scope === "verifier") delete entry.codeVerifier;
    if (!entry.tokens && !entry.clientInformation && !entry.codeVerifier) {
      delete store[this.#key];
    } else {
      store[this.#key] = entry;
    }
    writeStore(this.#storePath, store);
  }
}

export interface LoopbackCallbackServerOptions {
  /** Loopback bind address. Defaults to `127.0.0.1`. */
  host?: string;
  /** Port to bind. Defaults to `0` (ephemeral OS-assigned port). */
  port?: number;
  /** Callback pathname. Defaults to `/callback`. */
  path?: string;
}

export interface LoopbackCallbackResult {
  code: string;
  state?: string;
}

export interface WaitForCallbackOptions {
  expectedState?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LoopbackCallbackServer {
  readonly redirectUrl: string;
  readonly port: number;
  waitForCallback(options?: WaitForCallbackOptions): Promise<LoopbackCallbackResult>;
  close(): Promise<void>;
}

function sendHtml(response: ServerResponse, status: number, title: string, body: string): void {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><p>${body}</p>`);
}

/**
 * Start an ephemeral loopback HTTP server to receive an OAuth 2.1 authorization callback.
 */
export async function startLoopbackCallbackServer(
  options: LoopbackCallbackServerOptions = {},
): Promise<LoopbackCallbackServer> {
  const host = options.host ?? "127.0.0.1";
  const path = options.path ?? DEFAULT_CALLBACK_PATH;
  let settled = false;
  let expectedState: string | undefined;
  let resolveCallback: ((result: LoopbackCallbackResult) => void) | undefined;
  let rejectCallback: ((error: Error) => void) | undefined;
  let buffered: { result?: LoopbackCallbackResult; error?: Error } | undefined;

  const finish = (outcome: { result?: LoopbackCallbackResult; error?: Error }) => {
    if (settled) return;
    settled = true;
    if (outcome.error) {
      if (rejectCallback) rejectCallback(outcome.error);
      else buffered = outcome;
    } else if (outcome.result) {
      if (resolveCallback) resolveCallback(outcome.result);
      else buffered = outcome;
    }
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const requestUrl = new URL(req.url ?? "/", `http://${host}`);
    if (requestUrl.pathname !== path) {
      sendHtml(res, 404, "Not Found", "Not found.");
      return;
    }
    const error = requestUrl.searchParams.get("error");
    if (error) {
      const description = requestUrl.searchParams.get("error_description") ?? undefined;
      const uri = requestUrl.searchParams.get("error_uri") ?? undefined;
      sendHtml(res, 400, "Authorization Failed", "Authorization failed. You may close this window.");
      finish({ error: new OAuthError(error, description, uri) });
      return;
    }
    const state = requestUrl.searchParams.get("state") ?? undefined;
    if (expectedState !== undefined && state !== expectedState) {
      sendHtml(res, 400, "Invalid State", "OAuth state mismatch. You may close this window.");
      finish({ error: new OAuthError("invalid_state", "OAuth callback state mismatch") });
      return;
    }
    const code = requestUrl.searchParams.get("code");
    if (!code) {
      sendHtml(res, 400, "Missing Code", "Missing authorization code. You may close this window.");
      finish({ error: new OAuthError("invalid_request", "OAuth callback missing authorization code") });
      return;
    }
    sendHtml(res, 200, "Authorized", "Authorization complete. You may close this window.");
    finish({ result: state !== undefined ? { code, state } : { code } });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const displayHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const redirectUrl = `http://${displayHost}:${address.port}${path}`;

  const close = () =>
    new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });

  return {
    redirectUrl,
    port: address.port,
    waitForCallback(waitOptions: WaitForCallbackOptions = {}): Promise<LoopbackCallbackResult> {
      expectedState = waitOptions.expectedState;
      if (buffered) {
        if (buffered.error) return Promise.reject(buffered.error);
        return Promise.resolve(buffered.result!);
      }
      return new Promise<LoopbackCallbackResult>((resolve, reject) => {
        const timeoutMs = waitOptions.timeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          cleanup();
          reject(waitOptions.signal?.reason instanceof Error ? waitOptions.signal.reason : new Error("OAuth login aborted"));
        };
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          waitOptions.signal?.removeEventListener("abort", onAbort);
        };
        if (waitOptions.signal?.aborted) {
          onAbort();
          return;
        }
        waitOptions.signal?.addEventListener("abort", onAbort, { once: true });
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            cleanup();
            reject(new OAuthError("timeout", "Timed out waiting for OAuth callback"));
          }, timeoutMs);
        }
        resolveCallback = (result) => {
          cleanup();
          resolve(result);
        };
        rejectCallback = (error) => {
          cleanup();
          reject(error);
        };
      });
    },
    close,
  };
}

export interface AuthorizeInteractiveOptions {
  serverUrl: string | URL;
  provider: FileOAuthClientProvider;
  scope?: string;
  resourceMetadataUrl?: string | URL;
  fetchFn?: FetchLike;
  loopback?: LoopbackCallbackServerOptions;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Run a complete interactive OAuth 2.1 browser login using an ephemeral loopback callback server.
 */
export async function authorizeInteractive(options: AuthorizeInteractiveOptions): Promise<AuthResult> {
  const loopback = await startLoopbackCallbackServer(options.loopback);
  const previousRedirectUrl = options.provider.redirectUrl;
  options.provider.setRedirectUrl(loopback.redirectUrl);
  try {
    const initial = await auth(options.provider, {
      serverUrl: options.serverUrl,
      scope: options.scope,
      resourceMetadataUrl: options.resourceMetadataUrl,
      fetchFn: options.fetchFn,
    });
    if (initial === "AUTHORIZED") return "AUTHORIZED";
    const { code } = await loopback.waitForCallback({
      expectedState: options.provider.lastState,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    return await auth(options.provider, {
      serverUrl: options.serverUrl,
      authorizationCode: code,
      scope: options.scope,
      resourceMetadataUrl: options.resourceMetadataUrl,
      fetchFn: options.fetchFn,
    });
  } finally {
    options.provider.setRedirectUrl(previousRedirectUrl);
    await loopback.close();
  }
}

export interface CreateAuthProviderOptions extends SecretResolver {
  environment?: Environment;
  storePath?: string;
  redirectUrl?: string | URL;
  onRedirect?: (authorizationUrl: URL, context: AuthContext) => void | Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseScope(authConfig: Record<string, unknown>): string | undefined {
  if (typeof authConfig.scope === "string" && authConfig.scope.length > 0) return authConfig.scope;
  if (Array.isArray(authConfig.scopes)) {
    const scopes = authConfig.scopes.filter((item): item is string => typeof item === "string" && item.length > 0);
    if (scopes.length > 0) return scopes.join(" ");
  }
  return undefined;
}

/**
 * Build a per-backend `AuthProviderResolver` from a loaded AHP registration:
 * - `authentication.type === "bearer"` -> `undefined` (handled by SDK static bearer auth)
 * - `authentication.type === "oauth"` with `flow === "client_credentials"` -> `ClientCredentialsProvider`
 * - other OAuth or HTTP backends -> `FileOAuthClientProvider` with `0600` JSON persistence
 */
export function createAuthProvider(
  registration: { hooks: readonly Record<string, unknown>[] },
  options: CreateAuthProviderOptions = {},
): AuthProviderResolver {
  const environment = options.environment ?? process.env;
  const storePath = options.storePath ?? defaultOAuthStorePath(environment);
  const byId = new Map<string, Record<string, unknown>>();
  for (const backend of registration.hooks) {
    if (typeof backend.id === "string") byId.set(backend.id, backend);
  }
  const cache = new Map<string, OAuthClientProvider>();

  return async (context: AuthContext): Promise<OAuthClientProvider | undefined> => {
    const key = context.backendId ?? context.url;
    const cached = cache.get(key);
    if (cached) return cached;

    const backend = context.backendId ? byId.get(context.backendId) : undefined;
    const authConfig = asRecord(backend?.authentication);
    if (authConfig?.type === "bearer") return undefined;

    if (authConfig?.type === "oauth" && authConfig.flow === "client_credentials") {
      const clientId = typeof authConfig.clientId === "string" ? authConfig.clientId : undefined;
      if (!clientId) {
        throw new OAuthError("invalid_client", `Backend "${key}" client_credentials config is missing clientId`);
      }
      let clientSecret: string | undefined;
      if (typeof authConfig.clientSecret === "string" && authConfig.clientSecret.length > 0) {
        clientSecret = authConfig.clientSecret;
      } else if (typeof authConfig.clientSecretEnv === "string") {
        clientSecret = options.resolveEnvironmentVariable
          ? await options.resolveEnvironmentVariable(authConfig.clientSecretEnv, context)
          : environment[authConfig.clientSecretEnv];
      } else if (typeof authConfig.clientSecretRef === "string") {
        if (!options.resolveCredentialReference) {
          throw new OAuthError(
            "invalid_client",
            `Backend "${key}" requires resolveCredentialReference for clientSecretRef "${authConfig.clientSecretRef}"`,
          );
        }
        clientSecret = await options.resolveCredentialReference(authConfig.clientSecretRef, context);
      }
      if (!clientSecret) {
        throw new OAuthError("invalid_client", `Backend "${key}" client_credentials config is missing clientSecret`);
      }
      const method = authConfig.tokenEndpointAuthMethod;
      const tokenEndpointAuthMethod = method === "client_secret_basic" || method === "client_secret_post"
        ? method
        : undefined;
      const provider = new ClientCredentialsProvider({
        clientId,
        clientSecret,
        scope: parseScope(authConfig),
        clientName: DEFAULT_CLIENT_NAME,
        ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
      });
      cache.set(key, provider);
      return provider;
    }

    const scope = authConfig ? parseScope(authConfig) : undefined;
    const clientId = authConfig && typeof authConfig.clientId === "string" ? authConfig.clientId : undefined;
    const clientMetadataUrl = authConfig && typeof authConfig.clientMetadataUrl === "string"
      ? authConfig.clientMetadataUrl
      : undefined;
    const provider = new FileOAuthClientProvider({
      key,
      storePath,
      redirectUrl: options.redirectUrl,
      ...(clientMetadataUrl ? { clientMetadataUrl } : {}),
      ...(clientId ? { clientInformation: { client_id: clientId } } : {}),
      ...(scope ? { clientMetadata: { scope } } : {}),
      onRedirect: options.onRedirect ? (url) => options.onRedirect!(url, context) : undefined,
    });
    cache.set(key, provider);
    return provider;
  };
}
