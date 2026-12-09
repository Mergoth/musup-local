import type {
  SourceAttachment,
  SourceId,
  SourceItemFacts,
  SourceItemKind,
} from "../sources/types.js";

export type SendableMedia = {
  mediaId: string;
  kind: "picture" | "document";
  filePath: string;
  fileName?: string;
  mimeType?: string;
};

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
  // Set for message attachments (images or PDFs) stored on disk that can be forwarded with the digest.
  sendableAttachments?: SendableMedia[];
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
  documents?: { messageId: string; caption: string }[];
  failedChatCount?: number;
};
