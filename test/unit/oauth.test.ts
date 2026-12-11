import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Permission, state } from "agenthooksprotocol/client";
import { ClientCredentialsProvider, InMemoryOAuthClientProvider, OAuthError } from "agenthooksprotocol/oauth";
import { createHooks } from "../../src/shared/delivery.ts";
import {
  authorizeInteractive,
  createAuthProvider,
  defaultOAuthStorePath,
  FileOAuthClientProvider,
  startLoopbackCallbackServer,
} from "../../src/shared/oauth.ts";

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ahp-opencode-oauth-"));
  tempDirs.push(dir);
  return dir;
}

async function startHttpServer(
  handler: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, baseUrl: string) => void | Promise<void>,
): Promise<string> {
  let baseUrl = "";
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res, baseUrl));
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return baseUrl;
}

function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("defaultOAuthStorePath", () => {
  test("honours AHP_OAUTH_STORE_PATH, OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME, and HOME", () => {
    expect(defaultOAuthStorePath({ AHP_OAUTH_STORE_PATH: "/custom/oauth.json", HOME: "/h" }))
      .toBe("/custom/oauth.json");
    expect(defaultOAuthStorePath({ OPENCODE_CONFIG_DIR: "/cfg", XDG_CONFIG_HOME: "/xdg", HOME: "/h" }))
      .toBe("/cfg/ahp-oauth.json");
    expect(defaultOAuthStorePath({ XDG_CONFIG_HOME: "/xdg", HOME: "/h" }))
      .toBe("/xdg/opencode/ahp-oauth.json");
    expect(defaultOAuthStorePath({ HOME: "/h" }))
      .toBe("/h/.config/opencode/ahp-oauth.json");
  });
});

describe("FileOAuthClientProvider", () => {
  test("persists tokens, client information, and code verifier with 0600 permissions", () => {
    const dir = makeTempDir();
    const storePath = join(dir, "nested", "ahp-oauth.json");
    const provider = new FileOAuthClientProvider({
      key: "com.example.backend",
      storePath,
      redirectUrl: "http://127.0.0.1:8765/callback",
      clientInformation: { client_id: "static-client" },
    });

    // Read-only lookups must not create the file on disk.
    expect(provider.tokens()).toBeUndefined();
    expect(provider.clientInformation()).toEqual({ client_id: "static-client" });
    expect(existsSync(storePath)).toBe(false);

    provider.saveClientInformation({ client_id: "dcr-client", client_secret: "dcr-secret" });
    provider.saveTokens({ access_token: "tok-123", token_type: "Bearer", refresh_token: "ref-456" });
    provider.saveCodeVerifier("verifier-xyz");

    expect(existsSync(storePath)).toBe(true);
    expect(statSync(storePath).mode & 0o777).toBe(0o600);

    // Reload from disk via a fresh provider instance.
    const reloaded = new FileOAuthClientProvider({ key: "com.example.backend", storePath });
    expect(reloaded.clientInformation()).toEqual({ client_id: "dcr-client", client_secret: "dcr-secret" });
    expect(reloaded.tokens()).toEqual({ access_token: "tok-123", token_type: "Bearer", refresh_token: "ref-456" });
    expect(reloaded.codeVerifier()).toBe("verifier-xyz");

    // Different keys in the same store stay isolated.
    const other = new FileOAuthClientProvider({ key: "com.example.other", storePath });
    expect(other.tokens()).toBeUndefined();
    other.saveTokens({ access_token: "other-tok", token_type: "Bearer" });
    expect(reloaded.tokens()?.access_token).toBe("tok-123");

    // Scoped invalidation preserves other fields and 0600 mode.
    reloaded.invalidateCredentials("verifier");
    expect(() => reloaded.codeVerifier()).toThrow("No PKCE code verifier saved");
    expect(reloaded.tokens()?.access_token).toBe("tok-123");

    reloaded.invalidateCredentials("tokens");
    expect(reloaded.tokens()).toBeUndefined();
    expect(reloaded.clientInformation()?.client_id).toBe("dcr-client");

    reloaded.invalidateCredentials("all");
    expect(reloaded.clientInformation()).toBeUndefined();
    expect(other.tokens()?.access_token).toBe("other-tok");
    expect(statSync(storePath).mode & 0o777).toBe(0o600);
  });
});

describe("loopback callback & interactive login", () => {
  test("receives authorization code and validates state", async () => {
    const server = await startLoopbackCallbackServer();
    try {
      expect(server.redirectUrl).toBe(`http://127.0.0.1:${server.port}/callback`);
      const pending = server.waitForCallback({ expectedState: "expected-state", timeoutMs: 5000 });
      const response = await fetch(`${server.redirectUrl}?code=auth-code-1&state=expected-state`);
      expect(response.status).toBe(200);
      expect(await pending).toEqual({ code: "auth-code-1", state: "expected-state" });
    } finally {
      await server.close();
    }
  });

  test("rejects on state mismatch and OAuth error responses", async () => {
    const mismatchServer = await startLoopbackCallbackServer();
    try {
      const pending = mismatchServer.waitForCallback({ expectedState: "good-state", timeoutMs: 5000 });
      const [res] = await Promise.all([
        fetch(`${mismatchServer.redirectUrl}?code=abc&state=wrong-state`),
        expect(pending).rejects.toBeInstanceOf(OAuthError),
      ]);
      expect(res.status).toBe(400);
    } finally {
      await mismatchServer.close();
    }

    const errorServer = await startLoopbackCallbackServer();
    try {
      const pending = errorServer.waitForCallback({ timeoutMs: 5000 });
      const [res] = await Promise.all([
        fetch(`${errorServer.redirectUrl}?error=access_denied&error_description=User+cancelled`),
        expect(pending).rejects.toThrow("access_denied: User cancelled"),
      ]);
      expect(res.status).toBe(400);
    } finally {
      await errorServer.close();
    }
  });

  test("authorizeInteractive completes PRM -> AS discovery -> DCR -> PKCE -> token exchange and persists 0600 file", async () => {
    const dir = makeTempDir();
    const storePath = join(dir, "oauth.json");
    let tokenBody = "";

    const baseUrl = await startHttpServer(async (req, res, origin) => {
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname === "/.well-known/oauth-protected-resource/hooks") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          resource: `${origin}/hooks`,
          authorization_servers: [origin],
          scopes_supported: ["hooks:write"],
        }));
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          code_challenge_methods_supported: ["S256"],
          grant_types_supported: ["authorization_code", "refresh_token"],
        }));
        return;
      }
      if (url.pathname === "/register" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          client_id: "registered-client-1",
          redirect_uris: body.redirect_uris,
        }));
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        tokenBody = await readBody(req);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          access_token: "interactive-access-token",
          token_type: "Bearer",
          refresh_token: "interactive-refresh-token",
          expires_in: 3600,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const provider = new FileOAuthClientProvider({
      key: "com.example.interactive",
      storePath,
      onRedirect: async (authorizationUrl) => {
        // Simulate browser completing authorization and hitting the ephemeral loopback callback.
        const redirectUri = authorizationUrl.searchParams.get("redirect_uri")!;
        const stateParam = authorizationUrl.searchParams.get("state")!;
        expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
        expect(authorizationUrl.searchParams.get("client_id")).toBe("registered-client-1");
        const cb = new URL(redirectUri);
        cb.searchParams.set("code", "pkce-code-42");
        cb.searchParams.set("state", stateParam);
        const cbRes = await fetch(cb);
        expect(cbRes.status).toBe(200);
      },
    });

    const result = await authorizeInteractive({
      serverUrl: `${baseUrl}/hooks`,
      provider,
      timeoutMs: 5000,
    });

    expect(result).toBe("AUTHORIZED");
    const params = new URLSearchParams(tokenBody);
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("code")).toBe("pkce-code-42");
    expect(params.get("code_verifier")).toBeTruthy();
    expect(params.get("resource")).toBe(`${baseUrl}/hooks`);
    expect(provider.tokens()?.access_token).toBe("interactive-access-token");
    expect(provider.clientInformation()?.client_id).toBe("registered-client-1");
    expect(statSync(storePath).mode & 0o777).toBe(0o600);
  });
});

describe("createAuthProvider and Hooks wiring", () => {
  test("resolves ClientCredentialsProvider for client_credentials configs and authenticates Hooks end-to-end", async () => {
    let tokenRequests = 0;
    const seenAuthHeaders: (string | undefined)[] = [];

    const baseUrl = await startHttpServer(async (req, res, origin) => {
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname === "/.well-known/oauth-protected-resource/hooks") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          resource: `${origin}/hooks`,
          authorization_servers: [origin],
        }));
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          grant_types_supported: ["client_credentials"],
        }));
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        tokenRequests += 1;
        expect(req.headers.authorization).toBe(`Basic ${btoa("svc-client:svc-secret")}`);
        const params = new URLSearchParams(await readBody(req));
        expect(params.get("grant_type")).toBe("client_credentials");
        expect(params.get("scope")).toBe("hooks:write");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "cc-token-1", token_type: "Bearer", expires_in: 3600 }));
        return;
      }
      if (url.pathname === "/hooks" && req.method === "POST") {
        seenAuthHeaders.push(req.headers.authorization);
        if (req.headers.authorization !== "Bearer cc-token-1") {
          res.writeHead(401, {
            "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/hooks"`,
          });
          res.end();
          return;
        }
        const rpc = JSON.parse(await readBody(req)) as { id: string; method: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        if (rpc.method === "hooks/configuration") {
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "draft",
              configuration: {
                subscriptions: [{
                  mode: "intercept",
                  events: ["tool.before"],
                  timeoutMs: 5000,
                  failurePolicy: "fail-open",
                  content: { default: "body" },
                }],
              },
            },
          }));
          return;
        }
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { protocolVersion: "draft", effects: [] },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const registration = {
      protocolVersion: "draft" as const,
      hooks: [
        {
          id: "com.example.cc",
          transport: { type: "http", url: `${baseUrl}/hooks` },
          authentication: {
            type: "oauth",
            flow: "client_credentials",
            clientId: "svc-client",
            clientSecretEnv: "TEST_AHP_SECRET",
            issuer: "https://auth.example.com",
            resource: `${baseUrl}/hooks`,
            scopes: ["hooks:write"],
          },
        },
      ],
    };

    const hooks = createHooks(
      registration,
      "1.0.0",
      { toolBefore: { intercept: { deny: true } } },
      [],
      { environment: { TEST_AHP_SECRET: "svc-secret" } },
    );
    try {
      await hooks.initialized;
      expect(hooks.initializationDiagnostics).toEqual([]);
      expect(tokenRequests).toBe(1);

      const result = await hooks.toolBefore(
        {
          callId: "c1",
          name: "bash",
          origin: "native",
          path: "native",
          session: { id: "s1", cwd: "/tmp" },
          input: { command: "echo hi" },
        },
        { initialState: state.initial(Permission.None) },
      );
      expect(result.diagnostics).toHaveLength(0);
      // Initial unauthenticated config call (401) -> replayed config call -> tool.before call
      expect(seenAuthHeaders).toEqual([undefined, "Bearer cc-token-1", "Bearer cc-token-1"]);
    } finally {
      await hooks.close();
    }
  });

  test("supports clientSecretRef via resolveCredentialReference and returns undefined for static bearer", async () => {
    const registration = {
      hooks: [
        {
          id: "com.example.ref",
          transport: { type: "http", url: "https://hooks.example.com" },
          authentication: {
            type: "oauth",
            flow: "client_credentials",
            clientId: "ref-client",
            clientSecretRef: "vault://ahp/secret",
            issuer: "https://auth.example.com",
            resource: "https://hooks.example.com",
          },
        },
        {
          id: "com.example.bearer",
          transport: { type: "http", url: "https://bearer.example.com" },
          authentication: {
            type: "bearer",
            tokenEnv: "MY_BEARER",
          },
        },
      ],
    };

    const resolver = createAuthProvider(registration, {
      resolveCredentialReference: async (ref) => (ref === "vault://ahp/secret" ? "resolved-secret" : undefined),
    });
    expect(typeof resolver).toBe("function");
    const resolveFn = resolver as Extract<typeof resolver, Function>;

    const ccProvider = await resolveFn({ backendId: "com.example.ref", url: "https://hooks.example.com" });
    expect(ccProvider).toBeInstanceOf(ClientCredentialsProvider);
    expect(await ccProvider!.clientInformation()).toEqual({ client_id: "ref-client", client_secret: "resolved-secret" });

    const bearerProvider = await resolveFn({ backendId: "com.example.bearer", url: "https://bearer.example.com" });
    expect(bearerProvider).toBeUndefined();
  });

  test("createHooks forwards persisted FileOAuthClientProvider tokens and allows explicit authProvider override", async () => {
    const dir = makeTempDir();
    const storePath = join(dir, "oauth.json");
    const seeded = new FileOAuthClientProvider({ key: "com.example.persisted", storePath });
    seeded.saveTokens({ access_token: "persisted-token", token_type: "Bearer" });

    const received: string[] = [];
    const baseUrl = await startHttpServer(async (req, res, origin) => {
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname === "/hooks" && req.method === "POST") {
        if (req.headers.authorization) received.push(req.headers.authorization);
        const rpc = JSON.parse(await readBody(req)) as { id: string; method: string };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: rpc.method === "hooks/configuration"
            ? { protocolVersion: "draft", subscriptions: [] }
            : { outcome: "no_effect" },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const registration = {
      protocolVersion: "draft" as const,
      hooks: [{ id: "com.example.persisted", transport: { type: "http", url: `${baseUrl}/hooks` } }],
    };

    const hooksDefault = createHooks(registration, "1.0.0", {}, [], { oauthStorePath: storePath });
    try {
      await hooksDefault.initialized;
    } finally {
      await hooksDefault.close();
    }

    const explicitProvider = new InMemoryOAuthClientProvider({
      clientMetadata: { client_name: "explicit" },
      tokens: { access_token: "override-token", token_type: "Bearer" },
    });
    const hooksOverride = createHooks(registration, "1.0.0", {}, [], { authProvider: explicitProvider });
    try {
      await hooksOverride.initialized;
    } finally {
      await hooksOverride.close();
    }

    expect(received).toEqual(["Bearer persisted-token", "Bearer override-token"]);
  });
});
