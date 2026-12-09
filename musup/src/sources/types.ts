export type SourceId = "whatsapp" | "ipasen";

export type SourceItemKind =
  | "message"
  | "picture"
  | "voice"
  | "notice"
  | "grade"
  | "term_grade"
  | "activity"
  | "absence"
  | "event"
  | "authorization"
  | "signature";

export type SourceAttachment = {
  name: string;
  url?: string;
  mimeType?: string;
};

export type SourceItemFacts = Record<string, string | number | boolean>;

export type SourceItem = {
  source: SourceId;
  id: string;
  threadId: string;
  threadLabel: string;
  timestamp: number;
  sender?: string;
  kind: SourceItemKind;
  text: string;
  attachments?: SourceAttachment[];
  facts?: SourceItemFacts;
  // Optional WhatsApp extras kept so legacy WhatsApp consumers stay unchanged.
  senderJid?: string;
  fromMe?: boolean;
  messageType?: string;
};

export type SourceHealthState = "ok" | "needs_setup" | "needs_login" | "error";

export type SourceSyncStats = {
  at: string;
  emitted: number;
  ignored: number;
  ignoredByTopic: Record<string, number>;
  merged: number;
};

export type SourceHealth = {
  state: SourceHealthState;
  detail?: string;
  lastSuccessAt?: string;
  lastSync?: SourceSyncStats;
};

export type SourceEmit = (items: SourceItem[]) => number | void;

export interface Source {
  id: SourceId;
  start(emit: SourceEmit): Promise<void>;
  collect?(emit: SourceEmit): Promise<void>;
  health(): SourceHealth;
}
