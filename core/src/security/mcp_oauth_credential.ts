import { createHash } from 'node:crypto';
import path from 'node:path';
import type { KinDatabase } from '../storage/db.js';
import { SecretBroker } from './secret_broker.js';
import { SecretVault } from './secret_vault.js';

export interface McpOAuthBinding {
  configPath: string;
  name: string;
  resource: string;
}

export interface McpOAuthCredential {
  accessToken: string;
  clientId: string;
  tokenEndpoint: string;
  expiresAt?: number;
  refreshToken?: string;
}

const PROVIDER = 'mcp-oauth';

export function mcpOAuthCredentialId(binding: McpOAuthBinding): string {
  const configPath = path.resolve(binding.configPath);
  const identity = [process.platform === 'win32' ? configPath.toLowerCase() : configPath, binding.name, binding.resource];
  return `mcp-oauth-${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

export function saveMcpOAuthCredential(db: KinDatabase, binding: McpOAuthBinding, credential: McpOAuthCredential): void {
  const id = mcpOAuthCredentialId(binding);
  const encrypted = SecretVault.getInstance().encrypt(JSON.stringify(credential));
  const now = Date.now();
  db.execute(
    `INSERT INTO managed_credentials (id, provider, key_alias, secret_hash, masked_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET secret_hash = excluded.secret_hash, updated_at = excluded.updated_at,
        is_active = 1, scoped_grants_json = '[]'`,
    id, PROVIDER, `${binding.name} (connector sign-in)`, encrypted, 'OAuth credential', now, now,
  );
  SecretBroker.getInstance().registerSecretForRedaction(credential.accessToken);
  if (credential.refreshToken) SecretBroker.getInstance().registerSecretForRedaction(credential.refreshToken);
}

export function loadMcpOAuthCredential(db: KinDatabase, binding: McpOAuthBinding): McpOAuthCredential | undefined {
  const row = db.queryOne<{ secret_hash: string }>(
    'SELECT secret_hash FROM managed_credentials WHERE id = ? AND provider = ? AND is_active = 1',
    mcpOAuthCredentialId(binding), PROVIDER,
  );
  if (!row) return undefined;
  return JSON.parse(SecretVault.getInstance().decrypt(row.secret_hash)) as McpOAuthCredential;
}

export function removeMcpOAuthCredential(db: KinDatabase, binding: McpOAuthBinding): void {
  db.execute('DELETE FROM managed_credentials WHERE id = ? AND provider = ?', mcpOAuthCredentialId(binding), PROVIDER);
}
