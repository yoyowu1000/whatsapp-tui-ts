export type AttachmentKind = "image" | "video" | "audio" | "sticker" | "document";

type Account = string | object | null;

export interface PendingAttachment {
  readonly account: Account;
  path: string;
  kind: AttachmentKind;
}

const KIND_LABELS: Record<AttachmentKind, string> = {
  image: "Image",
  video: "Video",
  audio: "Audio",
  sticker: "Sticker",
  document: "File",
};

/** Each draft owns its labels. Two chats can both have a different [File 1]. */
export class DraftAttachments {
  private readonly pending = new Map<string, PendingAttachment>();
  private readonly counters = new Map<AttachmentKind, number>();

  constructor(private readonly currentAccount: () => Account) {}

  add(path: string, kind: AttachmentKind): string {
    const n = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, n);
    const label = `[${KIND_LABELS[kind]} ${n}]`;
    this.pending.set(label, { path, kind, account: this.currentAccount() });
    return label;
  }

  clear(): void {
    this.pending.clear();
    this.counters.clear();
  }

  parse(text: string) {
    const placeholder = /\[(Image|Video|Audio|Sticker|File) \d+\]/g;
    const attachments: PendingAttachment[] = [];
    for (const match of text.matchAll(placeholder)) {
      const attachment = this.pending.get(match[0]);
      if (!attachment || attachment.account !== this.currentAccount()) return null;
      attachments.push(attachment);
    }
    const textWithoutPlaceholders = text.replace(placeholder, "").replace(/\s+/g, " ").trim();
    return { attachments, textWithoutPlaceholders };
  }
}
