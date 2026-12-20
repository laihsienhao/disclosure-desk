export type Regime = 'EU' | 'UK';

export interface Pause {
  kind: 'id' | 'clarification' | 'fee';
  /** ISO YYYY-MM-DD (UTC) */
  requestedOn: string;
  /** ISO YYYY-MM-DD (UTC); undefined while the pause is still open */
  receivedOn?: string;
}

export interface DeadlineInput {
  regime: Regime;
  receivedOn: string;
  pauses: Pause[];
  extended: boolean;
}

export interface Deadline {
  /** '' while the clock is stopped by an open pause */
  dueOn: string;
  finalDueOn: string;
  notifyExtensionBy: string;
  pausedDays: number;
  ruleId: 'EU-ART12-3' | 'UK-ART12A';
  notes: string[];
}

export interface AdfNode { type: string; text?: string; attrs?: Record<string, unknown>; content?: AdfNode[] }
export interface MentionSpan { start: number; end: number; accountId: string }
export interface FlatText { text: string; mentions: MentionSpan[] }

export type SpanType = 'subject' | 'subject_ambiguous' | 'tp_mention' | 'tp_name' | 'tp_email' | 'tp_phone' | 'tp_id';
export interface Span { start: number; end: number; type: SpanType }
export interface SubjectProfile { accountId?: string; fullNames: string[]; aliases: string[]; emails: string[]; ids: string[]; firstName?: string; /** Set ONLY by the sample loader: with no accountId, classes a mention whose display name equals a subject name as the subject. */ matchMentionsByName?: boolean }
export interface DetectOptions { knownPeople: string[]; idPatterns: string[] /* regex sources */ }

export type QueryKind = 'mention' | 'creator' | 'contributor' | 'text' | 'firstName';
export interface PlannedQuery { kind: QueryKind; term: string; cql: string }
