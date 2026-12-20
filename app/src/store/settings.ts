import type { KvsLike } from './kvs';
import type { Settings } from './types';
import { SETTINGS_KEY } from './keys';

/** Staff names are redacted unless the case policy says otherwise. */
export const DEFAULT_SETTINGS: Settings = { retentionDays: 30, defaultRegime: 'UK', discloseStaffNamesDefault: false, idPatterns: ['E-\\d{5}'] };

/**
 * Deploy-time fallback for the case-team group id: the Forge environment variable DD_CASE_TEAM_GROUP
 * (`forge variables set DD_CASE_TEAM_GROUP <group id>`). Used ONLY while Settings stores no group, so
 * the Desk can be demonstrated without the Settings page. It is not a bypass: the
 * guard still checks group membership and still fails closed when neither is set.
 */
function envCaseTeamGroup(): string | undefined {
  const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.DD_CASE_TEAM_GROUP;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export async function getSettings(kvs: KvsLike): Promise<Settings> {
  const s: Settings = { ...DEFAULT_SETTINGS, ...(await kvs.get<Partial<Settings>>(SETTINGS_KEY)) };
  if (!(typeof s.caseTeamGroup === 'string' && s.caseTeamGroup.trim())) {
    const env = envCaseTeamGroup();
    if (env) s.caseTeamGroup = env;
  }
  return s;
}
export async function saveSettings(kvs: KvsLike, s: Settings): Promise<void> {
  for (const src of s.idPatterns) new RegExp(src, 'i'); // throws on an invalid pattern
  await kvs.set(SETTINGS_KEY, s);
}
