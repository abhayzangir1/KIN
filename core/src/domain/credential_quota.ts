interface CredentialUsage {
  current_spend_tokens?: number | null;
  max_spend_tokens?: number | null;
  usage_month_start?: number | null;
}

export function credentialMonthStart(now = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export function getCredentialQuota(credential: CredentialUsage, monthStart = credentialMonthStart()) {
  const storedMonth = credential.usage_month_start ?? monthStart;
  const usedTokens = storedMonth < monthStart ? 0 : credential.current_spend_tokens ?? 0;
  const limit = credential.max_spend_tokens ?? 0;
  return { usedTokens, exhausted: limit > 0 && usedTokens >= limit };
}
