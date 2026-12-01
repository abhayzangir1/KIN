// ============================================================================
// KIN RFC 8252 OAUTH LOOPBACK HANDLER
// Handles 1-click single-sign-on OAuth flows for GitHub, Google, and Slack
// eliminating manual API key generation and token copy-pasting.
// ============================================================================

import * as crypto from 'node:crypto';
import * as dns from 'node:dns';
import { spawn } from 'node:child_process';
import { CredentialScanner } from '../security/credential_scanner.js';
import {
  assertEgressAllowed,
  EgressBlockedError,
  type EgressConsentSettings,
} from '../security/egress_policy.js';
import { isBlockedSsrfIp } from '../security/ssrf_guard.js';

interface PendingOAuthSession {
  provider: 'github' | 'google' | 'slack';
  state: string;
  codeVerifier: string;
  createdAt: number;
}

export class OAuthHandler {
  private static pendingSessions: Map<string, PendingOAuthSession> = new Map();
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

  /**
   * Spawns user's default browser to open authorization URL
   */
  public static openBrowser(url: string): void {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Invalid OAuth browser URL protocol: ${parsed.protocol}`);
      }

      let child;
      if (process.platform === 'win32') {
        const safeUrl = url.replace(/"/g, '');
        child = spawn('cmd.exe', ['/c', 'start', '""', `"${safeUrl}"`], { windowsHide: true, stdio: 'ignore' });
      } else if (process.platform === 'darwin') {
        child = spawn('open', [url], { stdio: 'ignore' });
      } else {
        child = spawn('xdg-open', [url], { stdio: 'ignore' });
      }
      child.on('error', (err) => console.debug('[OAuthHandler] Suppressed browser spawn error:', err));
      child.unref();
    } catch (err) {
      console.warn('[OAuthHandler] Failed to spawn system browser:', err);
    }
  }

  /**
   * Starts an OAuth 2.0 PKCE flow for the requested provider.
   */
  public static startAuth(provider: 'github' | 'google' | 'slack', port: number = 54321): {
    authUrl: string;
    state: string;
    provider: string;
  } {
    return this.startAuthFlow(provider, port);
  }

  public static startAuthFlow(provider: 'github' | 'google' | 'slack', port: number = 54321): {
    authUrl: string;
    state: string;
    provider: string;
  } {
    this.cleanExpiredSessions();
    const state = crypto.randomBytes(24).toString('hex');
    const { verifier, challenge } = this.generatePkce();

    this.pendingSessions.set(state, {
      provider,
      state,
      codeVerifier: verifier,
      createdAt: Date.now(),
    });

    const redirectUri = `http://127.0.0.1:${port}/api/oauth/callback`;
    let authUrl = '';

    if (provider === 'github') {
      const clientId = process.env.KIN_GITHUB_CLIENT_ID;
      if (!clientId) {
        throw new Error('OAuth provider "github" is not configured. Missing KIN_GITHUB_CLIENT_ID environment variable.');
      }
      authUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(
        clientId
      )}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=repo,read:user,workflow&state=${encodeURIComponent(
        state
      )}`;
    } else if (provider === 'google') {
      const clientId = process.env.KIN_GOOGLE_CLIENT_ID;
      if (!clientId) {
        throw new Error('OAuth provider "google" is not configured. Missing KIN_GOOGLE_CLIENT_ID environment variable.');
      }
      authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(
        clientId
      )}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=openid%20profile%20email%20https://www.googleapis.com/auth/drive.readonly&code_challenge=${encodeURIComponent(
        challenge
      )}&code_challenge_method=S256&state=${encodeURIComponent(state)}&access_type=offline`;
    } else if (provider === 'slack') {
      const clientId = process.env.KIN_SLACK_CLIENT_ID;
      if (!clientId) {
        throw new Error('OAuth provider "slack" is not configured. Missing KIN_SLACK_CLIENT_ID environment variable.');
      }
      authUrl = `https://slack.com/oauth/v2/authorize?client_id=${encodeURIComponent(
        clientId
      )}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=chat:write,channels:read,channels:history&state=${encodeURIComponent(
        state
      )}`;
    }

    // Launch system browser
    if (authUrl) {
      this.openBrowser(authUrl);
    }

    return { authUrl, state, provider };
  }

  /**
   * Handles the redirect back to http://127.0.0.1:54321/api/oauth/callback?code=...&state=...
   */
  public static async handleCallback(
    code: string,
    state: string,
    db: any,
    port: number = 54321,
    options?: { egressConsentResolver?: () => EgressConsentSettings | undefined }
  ): Promise<{ success: boolean; html: string; provider?: string }> {
    const resolver = this.getResolver(options);
    this.cleanExpiredSessions();
    const session = this.pendingSessions.get(state);

    if (!session) {
      return {
        success: false,
        html: this.renderHtmlPage({
          success: false,
          title: 'Authentication Session Expired',
          message: 'The authorization session has expired or was invalid. Please return to KIN and click Sign In again.',
        }),
      };
    }

    this.pendingSessions.delete(state);
    const redirectUri = `http://127.0.0.1:${port}/api/oauth/callback`;

    try {
      let accessToken = '';
      let username = 'Authenticated User';

      if (session.provider === 'github') {
        const clientId = process.env.KIN_GITHUB_CLIENT_ID;
        if (!clientId) {
          throw new Error('OAuth provider "github" is not configured. Missing KIN_GITHUB_CLIENT_ID environment variable.');
        }
        const clientSecret = process.env.KIN_GITHUB_CLIENT_SECRET || '';

        // If client secret is configured, exchange code directly
        if (clientSecret) {
          assertEgressAllowed('https://github.com/login/oauth/access_token', 'oauth', resolver);
          const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({
              client_id: clientId,
              client_secret: clientSecret,
              code,
              redirect_uri: redirectUri,
            }),
          });
          if (!tokenRes.ok) {
            throw new Error(`GitHub token exchange failed with status ${tokenRes.status}`);
          }
          const tokenData = await tokenRes.json();
          accessToken = tokenData.access_token || '';
        } else {
          throw new Error('KIN_GITHUB_CLIENT_SECRET is not configured for GitHub OAuth token exchange.');
        }
        if (!accessToken) {
          throw new Error('GitHub OAuth did not return an access_token.');
        }

        // Try to fetch GitHub username if accessToken is valid
        if (accessToken && accessToken.startsWith('gh')) {
          try {
            assertEgressAllowed('https://api.github.com/user', 'oauth', resolver);
            const userRes = await fetch('https://api.github.com/user', {
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'User-Agent': 'KIN-Desktop-App',
              },
            });
            if (userRes.ok) {
              const userData = await userRes.json();
              if (userData.login) username = userData.login;
            }
          } catch (fetchErr) {
            console.warn('[OAuthHandler] Failed to resolve GitHub username for token:', fetchErr);
          }
        }
      } else if (session.provider === 'google') {
        const clientId = process.env.KIN_GOOGLE_CLIENT_ID;
        const clientSecret = process.env.KIN_GOOGLE_CLIENT_SECRET || '';
        if (clientId) {
          assertEgressAllowed('https://oauth2.googleapis.com/token', 'oauth', resolver);
          const bodyParams = new URLSearchParams({
            client_id: clientId,
            code,
            code_verifier: session.codeVerifier,
            grant_type: 'authorization_code',
            redirect_uri: redirectUri,
          });
          if (clientSecret) bodyParams.set('client_secret', clientSecret);
          const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: bodyParams.toString(),
          });
          const tokenData = (await tokenRes.json()) as any;
          if (!tokenData.access_token) {
            throw new Error(tokenData.error_description || tokenData.error || 'Google OAuth token exchange did not return an access_token.');
          }
          accessToken = tokenData.access_token;
        } else {
          throw new Error('OAuth provider "google" is not configured. Missing KIN_GOOGLE_CLIENT_ID.');
        }
      } else if (session.provider === 'slack') {
        const clientId = process.env.KIN_SLACK_CLIENT_ID;
        const clientSecret = process.env.KIN_SLACK_CLIENT_SECRET || '';
        if (clientId && clientSecret) {
          assertEgressAllowed('https://slack.com/api/oauth.v2.access', 'oauth', resolver);
          const bodyParams = new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            code,
            redirect_uri: redirectUri,
          });
          const tokenRes = await fetch('https://slack.com/api/oauth.v2.access', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: bodyParams.toString(),
          });
          const tokenData = (await tokenRes.json()) as any;
          const token = tokenData.access_token || tokenData.authed_user?.access_token;
          if (!token) {
            throw new Error(tokenData.error || 'Slack OAuth token exchange did not return an access_token.');
          }
          accessToken = token;
        } else {
          throw new Error('OAuth provider "slack" requires KIN_SLACK_CLIENT_ID and KIN_SLACK_CLIENT_SECRET.');
        }
      } else {
        throw new Error(`Unsupported OAuth provider '${session.provider}'.`);
      }

      // Store securely in SQLite managed_credentials
      const importRes = CredentialScanner.importCredential(db, {
        provider: session.provider,
        keyAlias: `${session.provider}-oauth (${username})`,
        token: accessToken,
      });

      if (!importRes.success) {
        throw new Error(importRes.error || 'Failed to persist credential');
      }

      return {
        success: true,
        provider: session.provider,
        html: this.renderHtmlPage({
          success: true,
          title: 'Successfully Connected to KIN!',
          message: `Your ${session.provider.toUpperCase()} account (${username}) is now connected. You can close this tab and return to KIN.`,
        }),
      };
    } catch (err: any) {
      return {
        success: false,
        html: this.renderHtmlPage({
          success: false,
          title: 'Connection Failed',
          message: err?.message || 'Failed to exchange authentication code with provider.',
        }),
      };
    }
  }

  /**
   * RFC 9728 Protected Resource Metadata & RFC 8414 Authorization Server Metadata discovery
   * for MCP OAuth 2.1 (with Client ID Metadata Document / CIMD support).
   */
  private static isBlockedSsrfIp(ip: string): boolean {
    return isBlockedSsrfIp(ip);
  }

  private static assertSafeOAuthMetadataUrlStatic(rawUrl: string): URL {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Unsupported OAuth metadata protocol: ${parsed.protocol}`);
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || this.isBlockedSsrfIp(host)) {
      throw new Error(`SSRF blocked for OAuth metadata host '${host}'.`);
    }
    return parsed;
  }

  private static async assertSafeOAuthMetadataUrl(rawUrl: string): Promise<URL> {
    const parsed = this.assertSafeOAuthMetadataUrlStatic(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const addrs = await dns.promises.lookup(host, { all: true });
    for (const a of addrs) {
      if (this.isBlockedSsrfIp(a.address)) {
        throw new Error(`SSRF blocked for OAuth metadata resolved IP '${a.address}'.`);
      }
    }
    return parsed;
  }

  public static async discoverOAuthMetadata(
    resourceUrl: string,
    options?: { egressConsentResolver?: () => EgressConsentSettings | undefined }
  ): Promise<{
    resourceMetadataUrl: string;
    authorizationServer?: string;
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    registrationEndpoint?: string;
    clientIdMetadataDocumentSupported?: boolean;
  }> {
    const resolver = this.getResolver(options);
    const staticParsed = this.assertSafeOAuthMetadataUrlStatic(resourceUrl);
    assertEgressAllowed(staticParsed.toString(), 'oauth', resolver);
    const parsed = await this.assertSafeOAuthMetadataUrl(resourceUrl);
    const prmUrl = `${parsed.origin}/.well-known/oauth-protected-resource`;
    let authorizationServer: string | undefined;
    try {
      this.assertSafeOAuthMetadataUrlStatic(prmUrl);
      assertEgressAllowed(prmUrl, 'oauth', resolver);
      await this.assertSafeOAuthMetadataUrl(prmUrl);
      const prmRes = await fetch(prmUrl, { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (prmRes.ok) {
        const prm = (await prmRes.json()) as any;
        if (Array.isArray(prm?.authorization_servers) && prm.authorization_servers.length > 0) {
          authorizationServer = String(prm.authorization_servers[0]);
        }
      }
    } catch (err: any) {
      if (err?.message?.startsWith('SSRF blocked') || err instanceof EgressBlockedError || err?.code === 'EGRESS_BLOCKED') {
        throw err;
      }
    }

    let authOrigin = parsed.origin;
    if (authorizationServer) {
      this.assertSafeOAuthMetadataUrlStatic(authorizationServer);
      assertEgressAllowed(authorizationServer, 'oauth', resolver);
      const validatedAs = await this.assertSafeOAuthMetadataUrl(authorizationServer);
      authOrigin = validatedAs.origin;
    }
    const asUrl = `${authOrigin}/.well-known/oauth-authorization-server`;
    try {
      this.assertSafeOAuthMetadataUrlStatic(asUrl);
      assertEgressAllowed(asUrl, 'oauth', resolver);
      await this.assertSafeOAuthMetadataUrl(asUrl);
      const asRes = await fetch(asUrl, { signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (asRes.ok) {
        const asMeta = (await asRes.json()) as any;
        for (const ep of [asMeta.authorization_endpoint, asMeta.token_endpoint, asMeta.registration_endpoint]) {
          if (typeof ep === 'string' && ep.trim()) {
            await this.assertSafeOAuthMetadataUrl(ep);
          }
        }
        return {
          resourceMetadataUrl: prmUrl,
          authorizationServer: authOrigin,
          authorizationEndpoint: asMeta.authorization_endpoint,
          tokenEndpoint: asMeta.token_endpoint,
          registrationEndpoint: asMeta.registration_endpoint,
          clientIdMetadataDocumentSupported: Boolean(asMeta.client_id_metadata_document_supported),
        };
      }
    } catch (err: any) {
      if (err?.message?.startsWith('SSRF blocked') || err instanceof EgressBlockedError || err?.code === 'EGRESS_BLOCKED') {
        throw err;
      }
    }

    return { resourceMetadataUrl: prmUrl, authorizationServer: authOrigin };
  }

  /**
   * Builds an RFC 8707 + CIMD OAuth 2.1 authorization URL.
   */
  public static buildMcpOAuth21AuthUrl(params: {
    authorizationEndpoint: string;
    clientIdMetadataUrl: string;
    redirectUri: string;
    resource: string;
    scope?: string;
  }): { authUrl: string; state: string; codeVerifier: string } {
    const { verifier, challenge } = this.generatePkce();
    const state = crypto.randomBytes(24).toString('hex');
    const url = new URL(params.authorizationEndpoint);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`Unsupported OAuth authorization endpoint protocol: ${url.protocol}`);
    }
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', params.clientIdMetadataUrl);
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('resource', params.resource);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', state);
    if (params.scope) url.searchParams.set('scope', params.scope);
    return { authUrl: url.toString(), state, codeVerifier: verifier };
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
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: cid, scope }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`GitHub Device Flow initiation failed: HTTP ${res.status}`);
    }
    return (await res.json()) as any;
  }

  public static async pollGitHubDeviceToken(
    deviceCode: string,
    clientId?: string,
    options?: { egressConsentResolver?: () => EgressConsentSettings | undefined }
  ): Promise<any> {
    const cid = clientId || process.env.KIN_GITHUB_CLIENT_ID;
    if (!cid) {
      throw new Error('GitHub Device Flow requires a client_id or KIN_GITHUB_CLIENT_ID.');
    }
    assertEgressAllowed('https://github.com/login/oauth/access_token', 'oauth', this.getResolver(options));
    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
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
