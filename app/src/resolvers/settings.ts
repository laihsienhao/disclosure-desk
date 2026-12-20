import Resolver from '@forge/resolver';
import { makeSettingsHandlers } from './settingsHandlers';
import { settingsForgeDeps } from './settingsForge';

/** Settings resolver: its own Forge function, separate from the Desk resolver. Every definition is admin-gated. */
const h = makeSettingsHandlers(settingsForgeDeps);
const resolver = new Resolver();
for (const name of Object.keys(h) as Array<keyof typeof h>) resolver.define(name, h[name] as never);

export const handler = resolver.getDefinitions();
