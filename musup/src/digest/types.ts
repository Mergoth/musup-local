import type {
  SourceAttachment,
  SourceId,
  SourceItemFacts,
  SourceItemKind,
} from "../sources/types.js";

export type WhatsappMessage = {
  source?: SourceId;
  kind?: SourceItemKind;
  messageId: string;
  chatJid: string;
  chatLabel: string;
  senderJid?: string;
  senderName?: string;
  fromMe: boolean;
  timestamp: number;
  messageDateUtc: string;
  messageType: string;
  text: string;
  attachments?: SourceAttachment[];
  facts?: SourceItemFacts;
  // Set for pictures whose file is still on disk and can be sent with the digest.
  sendablePicture?: boolean;
  pictureFilePath?: string;
};

export type DigestResult = {
  status: "ok" | "no_messages" | "disabled" | "error";
  messageCount: number;
  from: string;
  to: string;
  summary?: string;
  reason?: string;
  error?: string;
  deliveredToTelegram?: boolean;
  deliveredToWhatsapp?: boolean;
  pictures?: { messageId: string; caption: string }[];
};
