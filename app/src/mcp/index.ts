import { guardedAction } from '../authzForge';
import { forgeKvs } from '../store/kvs';
import { makeMcpTools } from './tools';

/** MCP tool handlers (manifest `rovo:mcp` tools). Metadata only; see tools.ts. */
const t = makeMcpTools({ guardedAction, kvs: forgeKvs });

export const listCases = t['list-cases'];
export const getCaseStatus = t['get-case-status'];
export const getSearchLogSummary = t['get-search-log-summary'];
