import type { SpaceOption } from '../confluenceApi';
import type { KvsLike } from '../store/kvs';
import type { Settings } from '../store/types';
import type { Regime } from '../engine/types';
import { DEFAULT_SETTINGS, getSettings, saveSettings } from '../store/settings';
import { SETTINGS_KEY } from '../store/keys';
import { loadSample, sampleStatus, type SampleApi } from '../sample/loader';

/** The settings module's key in manifest.yml. Settings resolvers refuse any other module. */
export const SETTINGS_MODULE_KEY = 'disclosure-desk-settings';

export interface SettingsRefusal { error: { code: 'NOT_ADMIN' | 'NO_CASE_TEAM_GROUP' | 'INVALID'; message: string } }
export interface GroupOption { id: string; name: string }
type AReq<P> = { payload?: P; context: { accountId: string } };
type Req<P> = { payload?: P; context?: { accountId?: string; moduleKey?: string } };

export interface SettingsDeps {
  kvs: KvsLike;
  /** True only for a Confluence site admin. May throw: any throw or non-true means refusal. */
  isAdmin(accountId: string): Promise<boolean>;
  searchGroups(query: string): Promise<GroupOption[]>;
  isGroupMember(accountId: string, groupId: string): Promise<boolean>;
  listSpaces(): Promise<SpaceOption[]>;
  sampleApi(): SampleApi;
  now?: () => Date;
}

const notAdmin = (message = 'Only a Confluence admin can use Disclosure Desk settings.'): SettingsRefusal => ({ error: { code: 'NOT_ADMIN', message } });
const invalid = (message: string): SettingsRefusal => ({ error: { code: 'INVALID', message } });

/**
 * Resolvers for the Settings page only. Bound to their own Forge function (not the Desk resolver), and
 * every one runs the admin gate first: the module key must be the settings module and the caller must
 * pass isAdmin. Any doubt (missing id, wrong module, failed or false check) is a NOT_ADMIN refusal.
 */
export function makeSettingsHandlers(deps: SettingsDeps) {
  const { kvs } = deps;
  function admin<P, R>(h: (req: { payload?: P; context: { accountId: string } }) => Promise<R>) {
    return async (req: Req<P>): Promise<R | SettingsRefusal> => {
      const id = req?.context?.accountId;
      if (req?.context?.moduleKey !== SETTINGS_MODULE_KEY) return notAdmin();
      if (typeof id !== 'string' || id.trim() === '') return notAdmin();
      let ok = false;
      try { ok = (await deps.isAdmin(id)) === true; } catch { return notAdmin('Admin status could not be verified.'); }
      if (!ok) return notAdmin();
      return h({ ...(req.payload !== undefined ? { payload: req.payload } : {}), context: { accountId: id } });
    };
  }
  const effectiveGroup = async () => (await getSettings(kvs)).caseTeamGroup;

  return {
    /** The saved settings, plus where the effective case-team group comes from and whether the admin is in it. */
    getSettings: admin(async (req) => {
      const stored = { ...DEFAULT_SETTINGS, ...(await kvs.get<Partial<Settings>>(SETTINGS_KEY)) };
      const eff = await getSettings(kvs);
      const savedGroup = typeof stored.caseTeamGroup === 'string' && stored.caseTeamGroup.trim() !== '';
      const source: 'saved' | 'env' | 'none' = savedGroup ? 'saved' : eff.caseTeamGroup ? 'env' : 'none';
      let adminInGroup: boolean | undefined;
      if (eff.caseTeamGroup) { try { adminInGroup = await deps.isGroupMember(req.context.accountId, eff.caseTeamGroup); } catch { adminInGroup = undefined; } }
      return { settings: { ...eff, ...(savedGroup ? {} : { caseTeamGroupName: undefined }) }, groupSource: source, adminInGroup };
    }),

    saveSettings: admin(async (req: AReq<{ caseTeamGroup?: unknown; caseTeamGroupName?: unknown; retentionDays?: unknown; defaultRegime?: unknown; discloseStaffNamesDefault?: unknown; idPatterns?: unknown }>) => {
      const p = req.payload ?? {};
      const cur = { ...DEFAULT_SETTINGS, ...(await kvs.get<Partial<Settings>>(SETTINGS_KEY)) } as Settings;
      const next: Settings = { ...cur };
      if (p.caseTeamGroup !== undefined) {
        if (typeof p.caseTeamGroup !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(p.caseTeamGroup.trim())) return invalid('Choose a group from the list: the case-team group is saved by its id.');
        next.caseTeamGroup = p.caseTeamGroup.trim();
        if (typeof p.caseTeamGroupName === 'string' && p.caseTeamGroupName.trim()) next.caseTeamGroupName = p.caseTeamGroupName.trim().slice(0, 200);
        else delete next.caseTeamGroupName;
      }
      if (p.retentionDays !== undefined) {
        if (typeof p.retentionDays !== 'number' || !Number.isInteger(p.retentionDays) || p.retentionDays < 1 || p.retentionDays > 3650) return invalid('Retention must be a whole number of days from 1 to 3650.');
        next.retentionDays = p.retentionDays;
      }
      if (p.defaultRegime !== undefined) {
        if (p.defaultRegime !== 'EU' && p.defaultRegime !== 'UK') return invalid('Default regime must be EU or UK.');
        next.defaultRegime = p.defaultRegime as Regime;
      }
      if (p.discloseStaffNamesDefault !== undefined) {
        if (typeof p.discloseStaffNamesDefault !== 'boolean') return invalid('Invalid staff-names default.');
        next.discloseStaffNamesDefault = p.discloseStaffNamesDefault;
      }
      if (p.idPatterns !== undefined) {
        if (!Array.isArray(p.idPatterns) || p.idPatterns.some((x) => typeof x !== 'string')) return invalid('ID patterns must be a list of text values.');
        next.idPatterns = (p.idPatterns as string[]).map((x) => x.trim()).filter(Boolean);
      }
      try { await saveSettings(kvs, next); } catch { return invalid('One of the ID patterns is not a valid regular expression.'); }
      return { saved: true as const };
    }),

    /** Group picker: names for people, ids for storage. Returns at most 20 matches. */
    searchGroups: admin(async (req: AReq<{ query?: unknown }>) => {
      const q = typeof req.payload?.query === 'string' ? req.payload.query.trim().slice(0, 100) : '';
      return (await deps.searchGroups(q)).slice(0, 20).map((g) => ({ id: g.id, name: g.name }));
    }),

    listSpaces: admin(async () => (await deps.listSpaces()).filter((s) => !s.key.startsWith('~')).sort((a, b) => a.name.localeCompare(b.name))),

    /** Refused until a case-team group is in effect, so the admin can open what they load. */
    loadSample: admin(async (req: AReq<{ spaceKey?: unknown }>) => {
      const key = req.payload?.spaceKey;
      if (typeof key !== 'string' || !/^[A-Za-z0-9~_-]{1,255}$/.test(key)) return invalid('Choose a space.');
      const group = await effectiveGroup();
      if (!group) return { error: { code: 'NO_CASE_TEAM_GROUP' as const, message: 'Save a case-team group before loading the sample.' } };
      return loadSample(key, { accountId: req.context.accountId }, { api: deps.sampleApi(), kvs, ...(deps.now ? { now: deps.now } : {}) });
    }),

    sampleStatus: admin(async (req: AReq<{ caseId?: unknown }>) => {
      const id = req.payload?.caseId;
      if (typeof id !== 'string' || !id || id.includes(':')) return invalid('Invalid case id.');
      return sampleStatus(id, { api: deps.sampleApi(), kvs });
    }),
  };
}
