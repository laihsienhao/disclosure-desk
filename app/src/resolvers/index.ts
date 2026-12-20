import Resolver from '@forge/resolver';
import { guardedResolver } from '../authzForge';
import { forgeKvs } from '../store/kvs';
import { forgeConfluence } from '../confluenceForge';
import { makeHandlers } from './handlers';

/** Desk resolver. Every definition comes from makeHandlers, so every one is guarded. */
const h = makeHandlers({ guardedResolver, kvs: forgeKvs, api: forgeConfluence });
const resolver = new Resolver();
resolver.define('createCase', h.createCase);
resolver.define('listCases', h.listCases);
resolver.define('runSearch', h.runSearch);
resolver.define('getItemView', h.getItemView);
resolver.define('decide', h.decide);
resolver.define('setOverride', h.setOverride);
resolver.define('confirmSubject', h.confirmSubject);
resolver.define('setPolicy', h.setPolicy);
resolver.define('setPause', h.setPause);
resolver.define('setExtended', h.setExtended);
resolver.define('listProposals', h.listProposals);
resolver.define('resolveProposal', h.resolveProposal);
resolver.define('buildPack', h.buildPack);
// Desk
resolver.define('getCase', h.getCase);
resolver.define('listItems', h.listItems);
resolver.define('listHoldEvents', h.listHoldEvents);
resolver.define('listSearchRuns', h.listSearchRuns);
resolver.define('checkDriftPage', h.checkDriftPage);
resolver.define('getPackStatus', h.getPackStatus);
resolver.define('listSpaces', h.listSpaces);
resolver.define('setSubject', h.setSubject);
resolver.define('addKnownPeople', h.addKnownPeople);
// Retention
resolver.define('closeCase', h.closeCase);

export const handler = resolver.getDefinitions();
