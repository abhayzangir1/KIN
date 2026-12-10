// ============================================================================
// KIN RFC 8252 OAUTH LOOPBACK HANDLER
// Handles authorization-code flows for GitHub, Google, and Slack.
// ============================================================================

import * as crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CredentialScanner } from '../security/credential_scanner.js';
import type { KinDatabase } from '../storage/db.js';
import {
  assertEgressAllowed,
  EgressBlockedError,
  type EgressConsentSettings,
} from '../security/egress_policy.js';
import { isBlockedSsrfIp } from '../security/ssrf_guard.js';
import { saveMcpOAuthCredential, type McpOAuthBinding, type McpOAuthCredential } from '../security/mcp_oauth_credential.js';

type OAuthProvider = 'github' | 'google' | 'slack';
type EgressResolver = () => EgressConsentSettings | undefined;

const providers = {
  github: {
    clientEnv: 'KIN_GITHUB_CLIENT_ID', secretEnv: 'KIN_GITHUB_CLIENT_SECRET', requiresSecret: true,
    authorize: 'https://github.com/login/oauth/authorize', token: 'https://github.com/login/oauth/access_token',
    scope: 'repo,read:user,workflow',
  },
  google: {
    clientEnv: 'KIN_GOOGLE_CLIENT_ID', secretEnv: 'KIN_GOOGLE_CLIENT_SECRET', requiresSecret: false,
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    scope: 'openid profile email https://www.googleapis.com/auth/drive.readonly',
  },
  slack: {
    clientEnv: 'KIN_SLACK_CLIENT_ID', requiresSecret: false,
    authorize: 'https://slack.com/oauth/v2/authorize', token: 'https://slack.com/api/oauth.v2.access',
    scope: 'chat:write,channels:read,channels:history',
  },
} as const;

function getRedirectUri(provider: OAuthProvider, port: number): string {
  return `http://${provider === 'slack' ? 'localhost' : '127.0.0.1'}:${port}/api/oauth/callback`;
}

interface PendingOAuthSession {
  db: KinDatabase;
  redirectUri: string;
  clientId: string;
  codeVerifier: string;
  createdAt: number;
}

interface PendingMcpOAuthSession extends PendingOAuthSession {
  provider: 'mcp';
  binding: McpOAuthBinding;
  issuer: string;
  requireIssuer: boolean;
  tokenEndpoint: string;
  isCurrent: () => boolean;
  onAuthorized: () => void;
}

export class OAuthHandler {
  private static pendingSessions = new Map<string, PendingMcpOAuthSession | (PendingOAuthSession & { provider: OAuthProvider })>();
  private static egressConsentResolver?: () => EgressConsentSettings | undefined;

  public static setEgressConsentResolver(resolver?: () => EgressConsentSettings | undefined): void {
    this.egressConsentResolver = resolver;
  }

  private static getResolver(options?: {
    egressConsentResolver?: () => EgressConsentSettings | undefined;
  }): (() => EgressConsentSettings | undefined) | undefined {
    return options?.egressConsentResolver ?? this.egressConsentResolver;
  }

  // Clean expired sessions older than 15 minutes
  private static cleanExpiredSessions(): void {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [state, session] of this.pendingSessions.entries()) {
      if (session.createdAt < cutoff) {
        this.pendingSessions.delete(state);
      }
    }
  }

  /**
   * Generates PKCE code challenge and verifier
   */
  private static generatePkce(): { verifier: string; challenge: string } {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
  }

  /** Opens a provider authorization page in the system browser for desktop callers. */
  private static openBrowser(url: string): void {
    const [command, ...args] = process.platform === 'win32'
      ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler', url]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', url];
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' });
    child.on('error', err => console.warn('[OAuthHandler] System browser launch failed:', err.name));
    child.unref();
  }

  public static startAuthFlow(
    provider: OAuthProvider, db: KinDatabase, port: number, resolver: EgressResolver, openInSystemBrowser = false,
  ): { authUrl: string; state: string; provider: OAuthProvider } {
    const endpoints = providers[provider];
    const clientId = process.env[endpoints.clientEnv]?.trim();
    if (!clientId) throw new Error(`OAuth provider "${provider}" is not configured. Missing ${endpoints.clientEnv} environment variable.`);
    if (endpoints.requiresSecret && !process.env[endpoints.secretEnv]?.trim()) {
      throw new Error(`OAuth provider "${provider}" is not configured. Missing ${endpoints.secretEnv} environment variable.`);
    }
    assertEgressAllowed(endpoints.authorize, 'oauth', resolver);
    this.cleanExpiredSessions();
    if (this.pendingSessions.size >= 128) throw new Error('Too many pending OAuth sign-ins. Wait for an existing session to expire.');
    const redirectUri = getRedirectUri(provider, port);
    const state = crypto.randomBytes(24).toString('hex');
    const pkce = this.generatePkce();
    const target = new URL(endpoints.authorize);
    target.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, scope: provider === 'slack' ? '' : endpoints.scope,
      response_type: 'code', state, code_challenge: pkce.challenge, code_challenge_method: 'S256',
    }).toString();
    if (provider === 'slack') target.searchParams.set('user_scope', endpoints.scope);
    if (provider === 'google') target.searchParams.set('access_type', 'offline');
    this.pendingSessions.set(state, { provider, db, redirectUri, clientId, codeVerifier: pkce.verifier, createdAt: Date.now() });
    const authUrl = target.toString();
    if (openInSystemBrowser) this.openBrowser(authUrl);
    return { authUrl, state, provider };
  }

  public static cancelProfileSessions(db: KinDatabase): void {
    for (const [state, session] of this.pendingSessions) {
      if (session.db === db) this.pendingSessions.delete(state);
    }
  }

  public static async startMcpAuthFlow(
    db: KinDatabase, port: number, binding: McpOAuthBinding, clientId: string, scope: string,
    resolver: EgressResolver, isCurrent: () => boolean, onAuthorized: () => void, openInSystemBrowser = false,
  ): Promise<{ authUrl: string }> {
    if (!clientId || clientId.length > 2048 || /[\x00-\x20\x7f]/.test(clientId) ||
        scope.length > 2048 || /[^\x20-\x7e]/.test(scope)) throw new Error('Invalid OAuth client ID or scope.');
    const metadata = await this.discoverOAuthMetadata(binding.resource, { egressConsentResolver: resolver });
    if (!metadata.supportsS256) throw new Error('The authorization server must advertise PKCE S256.');
    if (clientId.includes('://')) {
      const clientDocument = this.assertSafeOAuthMetadataUrlStatic(clientId);
      if (!metadata.clientIdMetadataDocumentSupported || clientDocument.pathname === '/') {
        throw new Error('The authorization server must support a Client ID Metadata Document with an HTTPS path.');
      }
    }
    const target = this.assertSafeOAuthMetadataUrlStatic(metadata.authorizationEndpoint);
    assertEgressAllowed(target.href, 'oauth', resolver);
    if (!isCurrent() || db.closed) throw new Error('The connector configuration changed during OAuth discovery.');
    this.cleanExpiredSessions();
    if (this.pendingSessions.size >= 128) throw new Error('Too many pending OAuth sign-ins. Wait for an existing session to expire.');
    const state = crypto.randomBytes(24).toString('hex');
    const pkce = this.generatePkce();
    const redirectUri = `http://127.0.0.1:${port}/api/oauth/callback`;
    for (const [key, value] of Object.entries({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state,
      code_challenge: pkce.challenge, code_challenge_method: 'S256', resource: binding.resource,
    })) target.searchParams.set(key, value);
    if (scope) target.searchParams.set('scope', scope);
    this.pendingSessions.set(state, {
      db, provider: 'mcp', redirectUri, clientId, codeVerifier: pkce.verifier, createdAt: Date.now(),
      binding, issuer: metadata.authorizationServer, requireIssuer: metadata.requiresIssuerOnCallback === true,
      tokenEndpoint: metadata.tokenEndpoint, isCurrent, onAuthorized,
    });
    const authUrl = target.href;
    if (openInSystemBrowser) this.openBrowser(authUrl);
    return { authUrl };
  }

  /** Handles an authorization callback for the daemon and profile that issued its state. */
  public static async handleCallback(
    code: string, state: string, db: KinDatabase, port: number,
    options?: { egressConsentResolver?: EgressResolver; issuer?: string },
  ): Promise<{ success: boolean; html: string; provider?: OAuthProvider }> {
    const failure = (message: string) => ({
      success: false, html: this.renderHtmlPage({ success: false, title: 'Connection Failed', message }),
    });
    const resolver = options?.egressConsentResolver;
    this.cleanExpiredSessions();
    const session = this.pendingSessions.get(state);
    const expectedUri = session?.provider === 'mcp'
      ? `http://127.0.0.1:${port}/api/oauth/callback`
      : session && getRedirectUri(session.provider, port);
    if (!session || session.db !== db || session.redirectUri !== expectedUri) {
      return failure('The authorization session has expired or was invalid. Return to KIN and sign in again.');
    }
    this.pendingSessions.delete(state);
    if (!code.trim()) return failure('Authorization did not return a code. Return to KIN and sign in again.');

    if (session.provider === 'mcp') {
      if (!session.isCurrent() || db.closed ||
          ((session.requireIssuer || options?.issuer !== undefined) && options?.issuer !== session.issuer)) {
        return failure('The connector or authorization server changed. Start sign-in again.');
      }
      try {
        const credential = await this.exchangeMcpToken(session.binding, session.clientId, session.tokenEndpoint, {
          grant_type: 'authorization_code', code, redirect_uri: session.redirectUri, code_verifier: session.codeVerifier,
        }, resolver);
        assertEgressAllowed(session.binding.resource, 'oauth', resolver);
        if (!session.isCurrent() || db.closed) return failure('The connector changed during sign-in. Start sign-in again.');
        saveMcpOAuthCredential(db, session.binding, credential);
        session.onAuthorized();
        return {
          success: true,
          html: this.renderHtmlPage({ success: true, title: 'Connector authorized', message: 'Return to KIN and test the saved connector.' }),
        };
      } catch (error) {
        return failure(error instanceof EgressBlockedError ? error.message : 'The connector could not complete sign-in. Check its OAuth registration and try again.');
      }
    }

    const { provider, clientId, codeVerifier, redirectUri } = session;
    const endpoints = providers[provider];
    try {
      const clientSecret = 'secretEnv' in endpoints ? process.env[endpoints.secretEnv]?.trim() : undefined;
      if (endpoints.requiresSecret && !clientSecret) return failure(`Missing ${endpoints.secretEnv}.`);
      assertEgressAllowed(endpoints.token, 'oauth', resolver);
      const body = new URLSearchParams({
        client_id: clientId, code, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: codeVerifier,
      });
      if (clientSecret) body.set('client_secret', clientSecret);
      const response = await fetch(endpoints.token, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), body,
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return failure(`The provider rejected the token exchange (HTTP ${response.status}).`);
      const tokens = await response.json();
      const token = provider === 'slack'
        ? tokens?.authed_user?.access_token ?? (tokens?.token_type === 'user' ? tokens?.access_token : undefined)
        : tokens?.access_token;
      if (tokens?.ok === false || tokens?.error || typeof token !== 'string' || !token.trim()) {
        return failure('The provider did not return a usable access token. Check the registered OAuth application and sign in again.');
      }

      // A distinct login must not inherit credential grants by sharing a generic account label.
      assertEgressAllowed(endpoints.token, 'oauth', resolver);
      const imported = CredentialScanner.importCredential(db, { provider, keyAlias: `${provider}-oauth-${state.slice(0, 12)}`, token });
      if (!imported.success) return failure('KIN could not save the credential. Check the local vault and try again.');
      return {
        success: true, provider,
        html: this.renderHtmlPage({
          success: true, title: 'Successfully Connected to KIN!',
          message: `Your ${provider.toUpperCase()} credential is saved. You can close this tab and return to KIN.`,
        }),
      };
    } catch (err) {
      return failure(err instanceof EgressBlockedError ? err.message : 'The provider could not complete sign-in. Return to KIN and try again.');
    }
  }

  private static isBlockedSsrfIp(ip: string): boolean {
    return isBlockedSsrfIp(ip);
  }

  private static assertSafeOAuthMetadataUrlStatic(rawUrl: string): URL {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Unsupported OAuth metadata protocol: ${parsed.protocol}`);
    }
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if ((!host.includes('.') && !host.startsWith('[')) ||
        host.endsWith('.localhost') || host.endsWith('.local') ||
        host.endsWith('.internal') || this.isBlockedSsrfIp(host)) {
      throw new Error(`SSRF blocked for OAuth metadata host '${host}'.`);
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      throw new Error('OAuth metadata URLs must use HTTPS without credentials or fragments.');
    }
    return parsed;
  }

  private static async readDiscoveryMetadata(
    url: URL,
    resolver: EgressResolver | undefined,
    form?: URLSearchParams,
  ): Promise<Record<string, unknown> | undefined> {
    this.assertSafeOAuthMetadataUrlStatic(url.href);
    assertEgressAllowed(url.href, 'oauth', resolver);
    return new Promise((resolve, reject) => {
      const requestOptions: https.RequestOptions & { autoSelectFamily: false } = {
        agent: false,
        autoSelectFamily: false,
        rejectUnauthorized: true,
        headers: { Accept: 'application/json', ...(form && { 'Content-Type': 'application/x-www-form-urlencoded' }) },
        signal: AbortSignal.timeout(5000),
        lookup: (host, _options, callback) => {
          dns.lookup(host, { all: true }, (error, addresses) => {
            const address = addresses?.[0];
            if (error || !address || addresses.some((entry) => this.isBlockedSsrfIp(entry.address))) {
              callback(error ?? new Error('OAuth metadata DNS resolution did not return exclusively public addresses.'), '', 0);
              return;
            }
            try {
              assertEgressAllowed(url.href, 'oauth', resolver);
            } catch (egressError) {
              callback(egressError as Error, '', 0);
              return;
            }
            callback(null, address.address, address.family);
          });
        },
      };
      const handleResponse = async (response: import('node:http').IncomingMessage) => {
        try {
          if (response.statusCode === 404) {
            response.destroy();
            resolve(undefined);
            return;
          }
          if (response.statusCode !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
            throw new Error('OAuth metadata endpoint did not return HTTP 200 with application/json.');
          }
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > 64 * 1024) throw new Error('OAuth metadata response exceeded 64 KiB.');
            chunks.push(chunk);
          }
          let metadata: unknown;
          try {
            metadata = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            throw new Error('OAuth metadata response contained invalid JSON.');
          }
          if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
            throw new Error('OAuth metadata must be a JSON object.');
          }
          resolve(metadata as Record<string, unknown>);
        } catch (error) {
          response.destroy();
          reject(error);
        }
      };
      const request = form
        ? https.request(url, { ...requestOptions, method: 'POST' }, handleResponse)
        : https.get(url, requestOptions, handleResponse);
      request.on('error', reject);
      if (form) request.end(form.toString());
    });
  }

  public static async exchangeMcpToken(
    binding: McpOAuthBinding, clientId: string, tokenEndpoint: string, grant: Record<string, string>,
    resolver: EgressResolver | undefined,
  ): Promise<McpOAuthCredential> {
    assertEgressAllowed(binding.resource, 'oauth', resolver);
    const tokens = await this.readDiscoveryMetadata(new URL(tokenEndpoint), resolver, new URLSearchParams({
      ...grant, client_id: clientId, resource: binding.resource,
    }));
    if (typeof tokens?.access_token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(tokens.access_token) ||
        typeof tokens.token_type !== 'string' || tokens.token_type.toLowerCase() !== 'bearer') {
      throw new Error('The authorization server did not return a valid bearer token.');
    }
    const expires = tokens.expires_in;
    const expiresAt = typeof expires === 'number' && Number.isInteger(expires) && expires > 0
      ? Date.now() + expires * 1000 : undefined;
    const refreshToken = typeof tokens.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : undefined;
    return { accessToken: tokens.access_token, clientId, tokenEndpoint, expiresAt, refreshToken };
  }

  public static async discoverOAuthMetadata(
    resourceUrl: string,
    options?: { egressConsentResolver?: () => EgressConsentSettings | undefined }
  ): Promise<{
    resourceMetadataUrl: string;
    authorizationServer: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    registrationEndpoint?: string;
    clientIdMetadataDocumentSupported?: boolean;
    supportsS256?: boolean;
    requiresIssuerOnCallback?: boolean;
  }> {
    const resolver = this.getResolver(options);
    const resource = this.assertSafeOAuthMetadataUrlStatic(resourceUrl);
    assertEgressAllowed(resource.href, 'oauth', resolver);
    const resourcePath = resource.pathname === '/' ? '' : resource.pathname;
    const resourceMetadataUrl = `${resource.origin}/.well-known/oauth-protected-resource${resourcePath}`;
    const prm = await this.readDiscoveryMetadata(new URL(resourceMetadataUrl), resolver);
    if (!prm) throw new Error('The protected resource metadata endpoint returned HTTP 404.');
    if (prm.resource !== resourceUrl || prm.signed_metadata !== undefined) {
      throw new Error('OAuth discovery requires unsigned metadata identifying the exact requested resource.');
    }
    const authorizationServer: unknown = Array.isArray(prm.authorization_servers) ? prm.authorization_servers[0] : undefined;
    if (typeof authorizationServer !== 'string') {
      throw new Error('The protected resource did not advertise an OAuth authorization server.');
    }
    const issuer = this.assertSafeOAuthMetadataUrlStatic(authorizationServer);
    if (issuer.search) throw new Error('OAuth issuer URLs must omit the query string.');
    const issuerPath = issuer.pathname.replace(/\/$/, '');
    const metadata = await this.readDiscoveryMetadata(new URL(`/.well-known/oauth-authorization-server${issuerPath}`, issuer), resolver)
      ?? await this.readDiscoveryMetadata(new URL(`/.well-known/openid-configuration${issuerPath}`, issuer), resolver)
      ?? (issuerPath
        ? await this.readDiscoveryMetadata(new URL(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`), resolver)
        : undefined);
    if (!metadata) throw new Error('Authorization server metadata was unavailable at the well-known endpoints.');
    if (metadata.issuer !== authorizationServer || metadata.signed_metadata !== undefined) {
      throw new Error('OAuth discovery requires unsigned metadata identifying the exact advertised issuer.');
    }
    const readEndpoint = (name: string) => {
      const endpoint = metadata[name];
      if (typeof endpoint !== 'string') throw new Error(`OAuth metadata must provide a valid ${name}.`);
      return this.assertSafeOAuthMetadataUrlStatic(endpoint).href;
    };
    return {
      resourceMetadataUrl,
      authorizationServer,
      authorizationEndpoint: readEndpoint('authorization_endpoint'),
      tokenEndpoint: readEndpoint('token_endpoint'),
      registrationEndpoint: metadata.registration_endpoint === undefined ? undefined : readEndpoint('registration_endpoint'),
      clientIdMetadataDocumentSupported: metadata.client_id_metadata_document_supported === true,
      ...(Array.isArray(metadata.code_challenge_methods_supported) && {
        supportsS256: metadata.code_challenge_methods_supported.includes('S256'),
      }),
      ...(metadata.authorization_response_iss_parameter_supported === true && { requiresIssuerOnCallback: true }),
    };
  }

  /**
   * GitHub Device Flow (RFC 8628) for headless/desktop OAuth without pre-registered secrets.
   */
  public static async startGitHubDeviceFlow(
    clientId?: string,
    scope: string = 'repo read:user',
    options?: { egressConsentResolver?: () => EgressConsentSettings | undefined }
  ): Promise<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    interval: number;
  }> {
    const cid = clientId || process.env.KIN_GITHUB_CLIENT_ID;
    if (!cid) {
      throw new Error('GitHub Device Flow requires a client_id or KIN_GITHUB_CLIENT_ID.');
    }
    assertEgressAllowed('https://github.com/login/device/code', 'oauth', this.getResolver(options));
    const res = await fetch('https://github.com/login/device/code', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: cid, scope }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`GitHub Device Flow initiation failed: HTTP ${res.status}`);
    }
    const data = await res.json();
    if (typeof data?.device_code !== 'string' || !data.device_code ||
        typeof data.user_code !== 'string' || !data.user_code ||
        data.verification_uri !== 'https://github.com/login/device' ||
        !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 ||
        !Number.isSafeInteger(data.interval) || data.interval <= 0) {
      throw new Error('GitHub did not return a valid device authorization. Check that Device Flow is enabled for this client.');
    }
    return data;
  }

  public static async pollGitHubDeviceToken(
    deviceCode: string,
    clientId?: string,
    options?: { egressConsentResolver?: () => EgressConsentSettings | undefined }
  ): Promise<{ access_token?: string; error?: string; interval?: number }> {
    const cid = clientId || process.env.KIN_GITHUB_CLIENT_ID;
    if (!cid) {
      throw new Error('GitHub Device Flow requires a client_id or KIN_GITHUB_CLIENT_ID.');
    }
    assertEgressAllowed('https://github.com/login/oauth/access_token', 'oauth', this.getResolver(options));
    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      redirect: 'error',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: cid,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`GitHub device token poll failed (${res.status})`);
    }
    return await res.json();
  }

  private static escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private static renderHtmlPage({
    success,
    title,
    message,
  }: {
    success: boolean;
    title: string;
    message: string;
  }): string {
    const safeTitle = this.escapeHtml(title);
    const safeMessage = this.escapeHtml(message);
    const bgColor = '#090d16';
    const cardBg = '#0f172a';
    const borderColor = success ? '#10b981' : '#ef4444';
    const iconColor = success ? '#10b981' : '#ef4444';
    const iconSvg = success
      ? `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${iconColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>`
      : `<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="${iconColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>KIN Authentication</title>
  <style>
    body {
      background-color: ${bgColor};
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 20px;
      box-sizing: border-box;
    }
    .card {
      background: ${cardBg};
      border: 1px solid ${borderColor}40;
      border-radius: 16px;
      padding: 36px 32px;
      max-width: 440px;
      width: 100%;
      text-align: center;
      box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.7);
    }
    .icon {
      margin-bottom: 20px;
      display: inline-block;
    }
    h1 {
      font-size: 20px;
      font-weight: 700;
      margin: 0 0 12px 0;
      color: #ffffff;
    }
    p {
      font-size: 13px;
      line-height: 1.6;
      color: #94a3b8;
      margin: 0 0 24px 0;
    }
    .btn {
      display: inline-block;
      padding: 10px 24px;
      background: #1e293b;
      color: #f8fafc;
      text-decoration: none;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      border: 1px solid #334155;
      cursor: pointer;
      transition: all 0.2s;
    }
    .btn:hover {
      background: #334155;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${iconSvg}</div>
    <h1>${safeTitle}</h1>
    <p>${safeMessage}</p>
    <button class="btn" onclick="window.close()">Close Window</button>
  </div>
  <script>
    setTimeout(function() {
      try { window.close(); } catch(e) { console.debug("Window close prevented by browser policy:", e); }
    }, 3000);
  </script>
</body>
</html>`;
  }
}
