import { Switch, Match, Show, createSignal, createEffect } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { useAppStore } from "./state.tsx";
import { useTheme } from "./theme.tsx";
import { useAppKeyboard } from "./keys.ts";
import { Layout } from "./layout.tsx";
import { QROverlay } from "./overlays/qr-code.tsx";
import { encodeForInline, transmitImages, clearAllImages, showFullView, IMAGE_MEDIA_TYPES, isInTmux, kittyWrite, type EncodedImage } from "./image.ts";
import { downloadAndCache, isDownloadable, knownFileExt, mediaCachePath } from "../wa/media.ts";
import { log } from "../utils/log.ts";
import { runInForeground, viewPdf } from "./foreground.ts";
import { chmodSync, writeFileSync, readFileSync, unlinkSync, existsSync, renameSync } from "fs";
import { resolveMentionDisplay, resolveSenderName, truncate } from "../utils/text.ts";
import type { StoreQueries } from "../store/queries.ts";
import type { WASocket } from "@whiskeysockets/baileys";
import type { InputMethods, ConfirmOption } from "./types.ts";
import type { MessageRow } from "../store/queries.ts";
import { isVisibleMessage, moveMessageCursor, visibleMessageIndex } from "./message-cursor.ts";
import { resolveQuote, formatQuoteForCopy } from "./message-quote.ts";
import { createYankSequence } from "./yank-sequence.ts";
import { buildMixedParts, planYank, visualSelection } from "./yank.ts";
import { copyImageFilesToClipboard, copyMixedToClipboard } from "../utils/clipboard-image.ts";

export function App(props: {
  queries: StoreQueries;
  getSock: () => WASocket | null;
  onQuit: () => void;
  registerShutdown?: (prepare: () => Promise<string>) => void;
  getRenderer: () => any;
}) {
  const dims = useTerminalDimensions();
  const { store, helpers } = useAppStore();
  const theme = useTheme();

  let messagesScrollRef: any;
  let chatListScrollRef: any;
  const subscribedPresence = new Set<string>();
  createEffect(() => {
    if (store.connection.status === "connected") subscribedPresence.clear();
  });

  // Track which messages we've already started encoding (prevents reactive loops)
  const encodingStarted = new Set<string>();

  let inputMethods: InputMethods | null = null;

  // Watch for new image messages in the currently viewed chat. Dedup lives
  // inside encodeImagesForChat so this effect and the resume-path callers
  // (full-view exit, editor resume, PDF viewer resume) can't race each
  // other into double-encoding the same messages.
  createEffect(() => {
    const jid = store.selectedChatJid;
    if (!jid) return;
    const msgs = store.messages[jid];
    if (!msgs) return;
    encodeImagesForChat(msgs);
  });

  // Full-size image file for a message: the cached download, or a fresh one
  // when connected. Null when the media has expired or we're offline.
  async function resolveImageFile(msg: MessageRow): Promise<string | null> {
    const row = props.queries.getMessage(msg.id) ?? msg;
    if (row.media_path && existsSync(row.media_path)) return row.media_path;
    const cached = mediaCachePath(row.id, row.mimetype, row.file_name);
    if (existsSync(cached)) return cached;
    const sock = props.getSock();
    if (!sock) return null;
    try {
      const path = await downloadAndCache(sock, row, props.queries);
      return path && existsSync(path) ? path : null;
    } catch {
      return null;
    }
  }

  const imageLabel = (n: number) => (n === 1 ? "image" : `${n} images`);

  // Fetch every image's file, in parallel. Map from message id to path;
  // images that couldn't be fetched are missing from it.
  async function fetchImageFiles(images: MessageRow[]): Promise<Map<string, string>> {
    if (images.length > 1) helpers.showToast(`Fetching ${imageLabel(images.length)}…`, "info", 1500);
    const paths = await Promise.all(images.map(resolveImageFile));
    const byId = new Map<string, string>();
    images.forEach((m, i) => { if (paths[i]) byId.set(m.id, paths[i]!); });
    return byId;
  }

  function imageUnavailableToast() {
    helpers.showToast(
      props.getSock() ? "Image unavailable — too old or expired" : "Not connected — can't fetch image",
      "error", 3000,
    );
  }

  const yankSequence = createYankSequence();

  async function copyOrToast(ticket: number, write: () => void | Promise<void>): Promise<boolean> {
    try {
      return await yankSequence.write(ticket, write) && yankSequence.isCurrent(ticket);
    } catch (e) {
      if (!yankSequence.isCurrent(ticket)) return false;
      helpers.showToast(`Copy failed: ${(e as Error)?.message ?? "unknown"}`, "error", 4000);
      return false;
    }
  }

  // Images only: each goes on the macOS clipboard as its file plus a PNG
  // (OSC 52 carries text only), so Finder, Slack and Mail attach them all.
  async function yankImages(images: MessageRow[], ticket: number) {
    const byId = await fetchImageFiles(images);
    if (!yankSequence.isCurrent(ticket)) return;
    if (byId.size === 0) return imageUnavailableToast();
    if (!(await copyOrToast(ticket, () => copyImageFilesToClipboard([...byId.values()])))) return;
    const missing = images.length - byId.size;
    helpers.showToast(`Copied ${imageLabel(byId.size)}${missing ? ` (${missing} unavailable)` : ""}`, "info", 2500);
  }

  // Text and images together: one document in chat order. Rich editors
  // (Notes, Mail, browser editors) paste text and pictures in place;
  // terminals get the text with each image as its file path.
  async function yankMixed(targets: MessageRow[], images: MessageRow[], texts: number, ticket: number, quoteOf: (m: MessageRow) => string | null) {
    const byId = await fetchImageFiles(images);
    if (!yankSequence.isCurrent(ticket)) return;
    const nameOf = (m: MessageRow) =>
      m.from_me ? "You" : resolveSenderName(props.queries, m.sender_jid || m.chat_jid, m.push_name);
    const parts = buildMixedParts(targets, (m) => byId.get(m.id), nameOf, quoteOf);
    if (!(await copyOrToast(ticket, () => copyMixedToClipboard(parts)))) return;
    const missing = images.length - byId.size;
    helpers.showToast(
      `Copied ${texts} message${texts === 1 ? "" : "s"} + ${imageLabel(byId.size)}${missing ? ` (${missing} unavailable)` : ""}`,
      "info", 2500,
    );
  }

  // Encode images for a chat — thumbnails first (instant), downloads in background
  async function encodeImagesForChat(msgs: import("../store/queries.ts").MessageRow[]) {
    // Filter to image types + dedup against encodingStarted, then claim the
    // IDs synchronously (before any await) so concurrent callers bail at the
    // filter instead of racing to encode the same messages.
    msgs = msgs.filter(m =>
      IMAGE_MEDIA_TYPES.has(m.media_type ?? m.type) &&
      !encodingStarted.has(m.id)
    );
    if (msgs.length === 0) return;
    for (const m of msgs) encodingStarted.add(m.id);
    log("image", `Chat ${store.selectedChatJid?.slice(0,12)}...: ${msgs.length} new images to encode`);
    const fs = await import("fs");
    const sock = props.getSock();

    // Phase 1: Encode from local cache or thumbnails (instant, no network)
    const encoded: EncodedImage[] = [];
    const needsDownload: import("../store/queries.ts").MessageRow[] = [];

    for (const m of msgs) {
      try {
        let imagePath = m.media_path;

        // Already cached on disk — use it directly
        if (imagePath && fs.existsSync(imagePath)) {
          const maxCols = m.type === "stickerMessage" ? 15 : 30;
          const img = await encodeForInline(imagePath, maxCols, 12);
          helpers.setEncodedImage(m.id, {
            cols: img.cols, rows: img.rows,
            placeholders: img.placeholders, fgHex: img.fgHex, imageId: img.imageId,
          });
          encoded.push(img);
          continue;
        }

        // Has thumbnail — use it immediately (no download needed for preview)
        if (m.thumbnail) {
          const thumbPath = `/tmp/wa-thumb-${m.id}.jpg`;
          fs.writeFileSync(thumbPath, Buffer.from(m.thumbnail, "base64"));
          const maxCols = m.type === "stickerMessage" ? 15 : 30;
          const img = await encodeForInline(thumbPath, maxCols, 12);
          helpers.setEncodedImage(m.id, {
            cols: img.cols, rows: img.rows,
            placeholders: img.placeholders, fgHex: img.fgHex, imageId: img.imageId,
          });
          encoded.push(img);
        }

        // Queue for background download only if downloadable
        if (!imagePath && sock && isDownloadable(m)) {
          needsDownload.push(m);
        }
      } catch (e) {
        log("image", `Encode failed for ${m.id}: ${(e as Error)?.message}`);
      }
    }

    // Transmit whatever we encoded so far (thumbnails + cached)
    if (encoded.length > 0) {
      log("image", `Encoded ${encoded.length} images (instant)`);
      const renderer = props.getRenderer();
      if (renderer) transmitImages(renderer, encoded);
    }

    // Phase 2: Background download of full-res images (non-blocking, parallel)
    if (needsDownload.length > 0 && sock) {
      log("image", `Downloading ${needsDownload.length} images in background...`);
      const CONCURRENCY = 3;
      for (let i = 0; i < needsDownload.length; i += CONCURRENCY) {
        const batch = needsDownload.slice(i, i + CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map(m => downloadAndCache(sock, m, props.queries))
        );
        // Encode any successful downloads and transmit
        const newEncoded: EncodedImage[] = [];
        for (let j = 0; j < results.length; j++) {
          const result = results[j]!;
          if (result.status === "fulfilled" && result.value) {
            const m = batch[j]!;
            try {
              const maxCols = m.type === "stickerMessage" ? 15 : 30;
              const img = await encodeForInline(result.value, maxCols, 12);
              helpers.setEncodedImage(m.id, {
                cols: img.cols, rows: img.rows,
                placeholders: img.placeholders, fgHex: img.fgHex, imageId: img.imageId,
              });
              newEncoded.push(img);
            } catch {}
          }
        }
        if (newEncoded.length > 0) {
          const renderer = props.getRenderer();
          if (renderer) transmitImages(renderer, newEncoded);
        }
      }
    }
  }

  // Open full-view image overlay
  async function openImageFullView(msgId: string) {
    const jid = store.selectedChatJid;
    if (!jid) return;
    const msgs = store.messages[jid];
    const msg = msgs?.find(m => m.id === msgId);
    if (!msg) return;

    // Try to get local path first, then download
    let path = msg.media_path;
    // A document cached by a build that trusted a mislabeled mimetype sits
    // under the wrong name (a spreadsheet as <id>.pdf). Move it to its real
    // name so the system viewer picks the right app.
    if (path && msg.file_name) {
      const canonical = mediaCachePath(msg.id, msg.mimetype, msg.file_name);
      if (path !== canonical && existsSync(path) && !existsSync(canonical)) {
        try {
          renameSync(path, canonical);
          props.queries.updateMediaPath(msg.id, canonical);
          path = canonical;
        } catch (e) {
          log("media", `Could not rename cached ${path}: ${(e as Error)?.message}`);
        }
      }
    }
    if (!path) {
      const sock = props.getSock();
      if (sock) path = await downloadAndCache(sock, msg, props.queries);
    }

    if (!path) return;

    const renderer = props.getRenderer();
    if (!renderer) return;

    await showFullView(renderer, path);

    // Re-transmit inline images after resume
    encodingStarted.clear();
    helpers.clearEncodedImages();
    const chatMsgs = store.messages[jid];
    if (chatMsgs) encodeImagesForChat(chatMsgs);
  }

  // The full-screen program cleared the alt screen, so inline images are
  // gone: encode and send them again for the open chat.
  function retransmitImagesAfterTakeover() {
    const jid = store.selectedChatJid;
    if (!jid) return;
    encodingStarted.clear();
    helpers.clearEncodedImages();
    clearAllImages();
    const chatMsgs = store.messages[jid];
    if (chatMsgs) encodeImagesForChat(chatMsgs);
  }

  // The input is unmounted on logout. Never write into a replacement chat
  // or account, even if it happens to have the same selected JID.
  const [recovery, setRecovery] = createSignal("");
  let editing: Promise<void> | null = null;
  let stopping = false;
  props.registerShutdown?.(async () => {
    stopping = true;
    await editing;
    return recovery();
  });

  async function openEditor() {
    const renderer = props.getRenderer();
    const input = inputMethods;
    if (!renderer || !input || input.jid !== store.selectedChatJid) return;

    const currentText = input.getText();
    const tmpFile = `/tmp/wa-edit-${crypto.randomUUID()}.txt`;
    let created = false;
    let accepted = false;
    try {
      writeFileSync(tmpFile, currentText, { flag: "wx", mode: 0o600 });
      created = true;
      // Shell, so $EDITOR may carry its own flags ("code -w").
      const editor = process.env.EDITOR || process.env.VISUAL || "vim";
      await runInForeground(renderer, `${editor} "${tmpFile}"`, [], { shell: true });
      if (stopping || inputMethods !== input || input.jid !== store.selectedChatJid) return;
      const saved = readFileSync(tmpFile, "utf-8");
      const newText = saved === currentText ? currentText : saved.replace(/\n$/, "") || currentText;
      if (newText !== currentText) {
        input.setText(newText);
        helpers.setMode("insert");
        helpers.setFocusZone("input");
      }
      accepted = input.getText() === newText;
    } catch (e) {
      log("editor", `Editor failed: ${String(e)}`);
      helpers.showToast("Editor failed — original draft kept", "error");
    } finally {
      if (created && existsSync(tmpFile)) {
        try {
          if (accepted) unlinkSync(tmpFile);
          else chmodSync(tmpFile, 0o600);
        } catch (e) {
          log("editor", `Draft cleanup failed: ${String(e)}`);
        }
        if (existsSync(tmpFile)) setRecovery(previous => previous + `Draft kept at ${tmpFile}\n`);
      }
      if (!stopping) retransmitImagesAfterTakeover();
    }
  }

  // Open video/audio/document with the appropriate viewer.
  // PDFs render inline via phosphor (which supports interactive PDF page nav
  // — same code path as image rendering). All other media types fall through
  // to the system viewer (QuickTime for video, etc.) spawned in the background
  // so the TUI stays active.
  async function openMediaExternal(msg: import("../store/queries.ts").MessageRow) {
    let path = msg.media_path;
    if (!path) {
      const sock = props.getSock();
      if (sock) path = await downloadAndCache(sock, msg, props.queries);
    }
    if (!path) {
      log("media", `No path for ${msg.id}`);
      return;
    }

    // Trust the document's own extension when it is a real one: wa-tui builds
    // before the send fix labeled every outgoing document application/pdf.
    // Otherwise ("Contract v1.2", no file name) the mimetype decides.
    const nameExt = knownFileExt(msg.file_name);
    const isPdf = nameExt ? nameExt === "pdf" : msg.mimetype === "application/pdf";

    if (isPdf) {
      // Render with phosphor — interactive page navigation built in.
      const renderer = props.getRenderer();
      if (!renderer) return;

      try {
        await viewPdf(renderer, path);
      } catch (e) {
        log("media", `phosphor PDF view failed: ${(e as Error)?.message}`);
      }

      retransmitImagesAfterTakeover();
      return;
    }

    // Non-PDF: spawn system viewer in background
    const isMac = process.platform === "darwin";
    try {
      const { spawn } = await import("child_process");
      if (isMac) {
        spawn("open", [path], { detached: true, stdio: "ignore" }).unref();
      } else {
        spawn("xdg-open", [path], { detached: true, stdio: "ignore" }).unref();
      }
      log("media", `Opened ${path} with ${isMac ? "open" : "xdg-open"}`);
    } catch (e) {
      log("media", `Failed to open: ${(e as Error)?.message}`);
    }
  }

  let originalLoadToken = 0;
  let originalLoading = false;
  let loadingChatJid: string | null = null;

  function cancelOriginalLoad(): boolean {
    if (!originalLoading) return false;
    originalLoadToken++;
    originalLoading = false;
    loadingChatJid = null;
    helpers.clearToast();
    return true;
  }

  function moveToLoadedMessage(jid: string, messageId: string, flash = true): boolean {
    const msgs = store.messages[jid] ?? [];
    const idx = msgs.findIndex((m) => m.id === messageId && isVisibleMessage(m));
    if (idx < 0) return false;
    helpers.setSelectedMessageIndex(idx);
    helpers.setFocusZone("messages");
    try { messagesScrollRef?.scrollChildIntoView?.(`msg-${messageId}`); } catch {}
    if (flash) helpers.flashMessage(messageId);
    return true;
  }

  async function jumpToOriginal() {
    const jid = store.selectedChatJid;
    if (!jid) return;
    const msgs = store.messages[jid] ?? [];
    const reply = msgs[store.selectedMessageIndex];
    const originalId = reply?.quoted_id;
    if (!reply || !originalId) return;

    // Check the DB first. This prevents a missing or cross-chat Original from
    // triggering an unnecessary history walk.
    const original = props.queries.getMessage(originalId);
    if (!original) {
      helpers.showToast("Original isn't saved in wa", "info", 4000);
      return;
    }
    if (!isVisibleMessage(original)) {
      helpers.showToast("Original isn't a displayed message", "info", 4000);
      return;
    }
    const chat = props.queries.getChat(jid);
    const sameChat = original.chat_jid === jid || original.chat_jid === chat?.lid_jid;
    if (!sameChat) {
      helpers.showToast("Original is saved in another chat", "info", 4000);
      return;
    }

    const currentPosition = reply.id;
    const token = ++originalLoadToken;
    originalLoading = true;
    loadingChatJid = jid;
    helpers.showToast("Loading…", "info", 60000);

    while (token === originalLoadToken) {
      if (moveToLoadedMessage(jid, originalId, false)) {
        originalLoading = false;
        loadingChatJid = null;
        helpers.pushJumpPosition(jid, currentPosition);
        helpers.flashMessage(originalId);
        helpers.clearToast();
        return;
      }

      const before = (store.messages[jid] ?? []).length;
      helpers.loadMoreMessages(jid);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (token !== originalLoadToken) return;
      const after = (store.messages[jid] ?? []).length;
      if (after <= before) {
        originalLoading = false;
        loadingChatJid = null;
        helpers.showToast("Original is saved but couldn't be loaded", "info", 5000);
        return;
      }
    }
  }

  function jumpBack() {
    const jid = store.selectedChatJid;
    if (!jid || originalLoading) return;
    const messageId = helpers.popJumpPosition(jid);
    if (!messageId) return;
    if (!moveToLoadedMessage(jid, messageId)) {
      helpers.showToast("Previous position is no longer loaded", "info", 4000);
    }
  }

  // Search overlays can switch chats through helpers.selectChat directly, so
  // cancel an in-flight history walk even when the keyboard path is bypassed.
  createEffect(() => {
    const jid = store.selectedChatJid;
    if (originalLoading && loadingChatJid !== jid) cancelOriginalLoad();
  });

  useAppKeyboard({
    onQuit() {
      clearAllImages();
      props.onQuit();
    },

    onSelectChat() {
      const jid = store.highlightedChatJid;
      if (originalLoading) cancelOriginalLoad();
      if (!jid) return;
      // Clear encode state BEFORE selectChat so the createEffect fired by
      // selectChat's setStore sees a fresh encodingStarted and runs a
      // single encode pass (no race with a direct call).
      if (store.selectedChatJid !== jid) {
        encodingStarted.clear();
        helpers.clearEncodedImages();
        clearAllImages();
      }
      helpers.selectChat(jid);
      const sock = props.getSock();
      if (!sock) return;
      // Mark messages as read on WhatsApp's server
      const msgs = store.messages[jid];
      if (msgs && msgs.length > 0) {
        const keys = msgs
          .filter((m) => m.from_me === 0 && m.status < 4)
          .slice(0, 20)
          .map((m) => ({
            remoteJid: jid,
            id: m.id,
            participant: jid.endsWith("@g.us") ? (m.sender_jid ?? undefined) : undefined,
          }));
        if (keys.length > 0) sock.readMessages(keys).catch(() => {});
      }
      // Subscribe to typing notifications
      if (!subscribedPresence.has(jid)) {
        subscribedPresence.add(jid);
        sock.presenceSubscribe(jid).catch(() => {});
      }

      // For groups: backfill the local participants table from baileys'
      // groupMetadata if our DB is empty for this group. Without this the
      // mention picker (`@` in groups) shows nothing because it reads from
      // the DB, and the info overlay also reports 0 members.
      if (jid.endsWith("@g.us")) {
        const existing = props.queries.getGroupParticipants(jid);
        if (existing.length === 0) {
          sock.groupMetadata(jid).then((meta: any) => {
            if (meta?.participants?.length) {
              const rows = meta.participants
                .map((p: any) => ({
                  group_jid: jid,
                  user_jid: typeof p === "string" ? p : (p?.id ?? ""),
                  role: typeof p === "object" ? (p?.admin ?? null) : null,
                }))
                .filter((r: any) => r.user_jid);
              try { props.queries.upsertGroupParticipants(jid, rows); } catch {}
            }
          }).catch(() => {});
        }
      }

    },

    onNavigateChatList(dir) {
      const chats = store.chats;
      if (chats.length === 0) return;
      const currentIdx = Math.max(0, chats.findIndex((c) => c.jid === store.highlightedChatJid));
      const newIdx = Math.max(0, Math.min(chats.length - 1, currentIdx + dir));
      helpers.setHighlightedChatJid(chats[newIdx]!.jid);
      if (chatListScrollRef) {
        const itemH = 2;
        const cursorY = newIdx * itemH;
        const viewTop = chatListScrollRef.scrollTop;
        const viewH = dims().height - 3; // terminal height minus borders + status bar
        const pad = 6;
        if (cursorY < viewTop + pad) {
          chatListScrollRef.scrollTop = Math.max(0, cursorY - pad);
        } else if (cursorY + itemH > viewTop + viewH - pad) {
          chatListScrollRef.scrollTop = cursorY + itemH - viewH + pad;
        }
      }
    },

    onJumpChatList(pos) {
      const chats = store.chats;
      if (chats.length === 0) return;
      if (pos === "first") {
        helpers.setHighlightedChatJid(chats[0]!.jid);
        if (chatListScrollRef) chatListScrollRef.scrollTop = 0;
      } else {
        helpers.setHighlightedChatJid(chats[chats.length - 1]!.jid);
        if (chatListScrollRef) chatListScrollRef.scrollTop = chatListScrollRef.scrollHeight;
      }
    },

    onJumpMessages(pos) {
      const jid = store.selectedChatJid;
      if (!jid) return;
      if (pos === "first") {
        helpers.loadMoreMessages(jid);
        const msgs = store.messages[jid];
        if (!msgs || msgs.length === 0) return;
        const index = moveMessageCursor(msgs, 0, msgs.length);
        if (index < 0) return;
        helpers.setSelectedMessageIndex(index);
        if (messagesScrollRef) messagesScrollRef.scrollTop = 0;
      } else {
        const msgs = store.messages[jid];
        if (!msgs || msgs.length === 0) return;
        const index = visibleMessageIndex(msgs, 0);
        if (index < 0) return;
        helpers.setSelectedMessageIndex(index);
        if (messagesScrollRef) messagesScrollRef.scrollTop = messagesScrollRef.scrollHeight;
      }
    },

    onScrollMessages(dir) {
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs || msgs.length === 0) return;
      const newIdx = moveMessageCursor(msgs, store.selectedMessageIndex, -dir);
      if (newIdx < 0) return;
      helpers.setSelectedMessageIndex(newIdx);
      // Scroll the selected message into view
      const targetMsg = msgs[newIdx];
      if (targetMsg && messagesScrollRef) {
        try { messagesScrollRef.scrollChildIntoView(`msg-${targetMsg.id}`); } catch {}
      }
    },

    onScrollMessagesPage(dir) {
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs) return;
      const maxIdx = msgs.length - 1;
      const step = 10;
      const newIdx = moveMessageCursor(msgs, store.selectedMessageIndex, -dir * step);
      if (newIdx < 0) return;
      helpers.setSelectedMessageIndex(newIdx);
      if (newIdx >= maxIdx - 5 && dir < 0) helpers.loadMoreMessages(jid);
      const targetMsg = msgs[newIdx];
      if (targetMsg && messagesScrollRef) {
        try { messagesScrollRef.scrollChildIntoView(`msg-${targetMsg.id}`); } catch {}
      }
    },

    async onYankMessage() {
      const ticket = yankSequence.begin();
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs || msgs.length === 0) return;
      const visual = store.mode === "visual";
      const targets = visual
        ? visualSelection(msgs, store.visualAnchorId, store.selectedMessageIndex)
        : [msgs[store.selectedMessageIndex]].filter((m): m is MessageRow => !!m);
      if (visual) helpers.exitVisual();

      // Snapshot the same Quote shown in the bubble before any downloads.
      const quotes = new Map(targets.map(m => [m.id, formatQuoteForCopy(resolveQuote(m, props.queries))]));
      const quoteOf = (m: MessageRow) => quotes.get(m.id) ?? null;
      const { images, texts } = planYank(targets, quoteOf);
      if (images.length > 0 && texts.length > 0) {
        await yankMixed(targets, images, texts.length, ticket, quoteOf);
      } else if (images.length > 0) {
        await yankImages(images, ticket);
      } else if (texts.length > 0) {
        const b64 = Buffer.from(texts.join("\n")).toString("base64");
        if (!(await copyOrToast(ticket, () => { kittyWrite(`\x1b]52;c;${b64}\x07`); }))) return;
        helpers.showToast(texts.length > 1 ? `Copied ${texts.length} messages` : "Copied to clipboard", "info", 2000);
      } else {
        helpers.showToast("Nothing to copy", "info", 2000);
      }
    },

    onReply() {
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs || msgs.length === 0) return;
      const msg = msgs[store.selectedMessageIndex];
      if (msg) {
        helpers.setReplyTo(msg.id);
        helpers.setMode("insert");
        helpers.setFocusZone("input");
        const preview = msg.text
          ? truncate(resolveMentionDisplay(msg.text, props.queries), 30)
          : "[media]";
        helpers.showToast(`Replying: ${preview}`, "info", 2000);
      }
    },

    onJumpOriginal() {
      void jumpToOriginal();
    },

    onJumpBack() {
      jumpBack();
    },

    onCancelOriginalLoad() {
      return cancelOriginalLoad();
    },

    onOpenImage() {
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs || msgs.length === 0) return;
      const msg = msgs[store.selectedMessageIndex];
      if (!msg) return;
      const mt = msg.media_type ?? msg.type;
      if (mt === "imageMessage" || mt === "stickerMessage") {
        openImageFullView(msg.id);
      } else if (mt === "videoMessage" || mt === "audioMessage" || mt === "documentMessage") {
        openMediaExternal(msg);
      } else if (msg.quoted_id) {
        // Enter keeps opening Reply media as before. Text Replies, and any
        // Reply type Enter cannot open, jump to their Original instead.
        void jumpToOriginal();
      }
    },

    onOpenEditor() {
      if (stopping || editing) return;
      editing = openEditor().catch(error => {
        log("editor", `Editor handoff failed: ${String(error)}`);
        helpers.showToast("Editor handoff failed", "error");
      }).finally(() => { editing = null; });
    },

    onTypeAt() {
      // Insert @ character into the textarea to trigger inline file completion
      setTimeout(() => {
        try { inputMethods?.setText((inputMethods?.getText() ?? "") + "@"); } catch {}
      }, 50);
    },

    onDeleteMessage() {
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs || msgs.length === 0) return;
      const msg = msgs[store.selectedMessageIndex];
      if (!msg) return;
      // Build options: always offer "for me", offer "for everyone" only when
      // the message is ours and within WhatsApp's 2-hour delete window.
      const nowSec = Math.floor(Date.now() / 1000);
      const withinWindow = nowSec - msg.timestamp < 2 * 60 * 60;
      const options: ConfirmOption[] = [
        { label: "Delete for me", value: "delete-me", danger: true },
        ...(msg.from_me === 1 && withinWindow
          ? [{ label: "Delete for everyone", value: "delete-everyone", danger: true } as ConfirmOption]
          : []),
        { label: "Cancel", value: "cancel" },
      ];
      const preview = msg.text
        ? truncate(resolveMentionDisplay(msg.text, props.queries), 40)
        : "[media]";
      helpers.setOverlay({
        type: "confirm",
        confirm: {
          title: "Delete message",
          message: preview,
          options,
          intent: "delete-message",
          data: { msgId: msg.id, jid },
        },
      });
      helpers.setMode("search"); // borrows search mode so the modal's input gets keys
    },

    onSaveMedia() {
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs || msgs.length === 0) return;
      const msg = msgs[store.selectedMessageIndex];
      if (!msg) return;
      const mt = msg.media_type ?? msg.type;
      const isMedia = mt === "imageMessage" || mt === "videoMessage" ||
                      mt === "audioMessage" || mt === "documentMessage" ||
                      mt === "stickerMessage";
      if (!isMedia) {
        helpers.showToast("Not a media message", "info", 2000);
        return;
      }
      const filename = msg.file_name ?? `${msg.id}`;
      helpers.setOverlay({
        type: "confirm",
        confirm: {
          title: "Save media",
          message: `Save ${filename} to ~/Downloads/wa-tui/?`,
          options: [
            { label: "Save", value: "save" },
            { label: "Cancel", value: "cancel" },
          ],
          intent: "save-media",
          data: { msgId: msg.id },
        },
      });
      helpers.setMode("search");
    },

    onReactMessage() {
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs || msgs.length === 0) return;
      const msg = msgs[store.selectedMessageIndex];
      if (!msg) return;
      helpers.setOverlay({
        type: "emoji-picker",
        emojiPickIntent: "react",
        emojiTargetMsgId: msg.id,
      });
      helpers.setMode("search");
    },

    onForwardMessage() {
      const jid = store.selectedChatJid;
      if (!jid) return;
      const msgs = store.messages[jid];
      if (!msgs || msgs.length === 0) return;
      const msg = msgs[store.selectedMessageIndex];
      if (!msg) return;
      helpers.setOverlay({
        type: "forward",
        forwardSourceMsgId: msg.id,
      });
      helpers.setMode("search");
    },

    onShowChatInfo() {
      const jid = store.selectedChatJid;
      if (!jid) return;
      helpers.setOverlay({
        type: "info",
        infoChatJid: jid,
      });
      helpers.setMode("search");
    },

    onMuteChat() {
      helpers.openMuteDialog();
    },

  });

  return (
    <box
      width={dims().width}
      height={dims().height}
      flexDirection="column"
      backgroundColor={theme.bg}
    >
      <Show when={recovery()}><text fg={theme.error}>{recovery()}</text></Show>
      <Switch>
        <Match when={store.connection.status === "qr"}>
          <QROverlay data={store.connection.qrData!} />
        </Match>

        <Match when={store.connection.status === "disconnected"}>
          <box flexGrow={1} justifyContent="center" alignItems="center" flexDirection="column" gap={1}>
            <text fg={theme.error}>Disconnected from WhatsApp</text>
            <text fg={theme.textMuted}>Press q to quit</text>
          </box>
        </Match>

        <Match when={store.connection.status === "connecting" || store.connection.status === "connected" || store.connection.status === "reconnecting"}>
          <Layout
            editorOpen={() => editing !== null}
            queries={props.queries}
            getSock={props.getSock}
            onQuit={props.onQuit}
            scrollRef={(el) => (messagesScrollRef = el)}
            chatListScrollRef={(el) => (chatListScrollRef = el)}
            inputMethodsRef={(methods) => { inputMethods = methods; }}
            onScrollToBottom={() => {
              helpers.setSelectedMessageIndex(0);
              const jid = store.selectedChatJid;
              if (jid) helpers.selectChat(jid);
              // Scroll the scrollbox to the bottom
              if (messagesScrollRef) {
                try {
                  messagesScrollRef.scrollTop = messagesScrollRef.scrollHeight;
                } catch {}
              }
            }}
          />
        </Match>
      </Switch>
    </box>
  );
}
