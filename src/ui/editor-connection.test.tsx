import { expect, it, afterEach } from "bun:test";
import { EventEmitter } from "node:events";
import { batch } from "solid-js";
import { testRender } from "@opentui/solid";
import type { WASocket } from "@whiskeysockets/baileys";
import { closeDb } from "../store/db.ts";
import { tempStores } from "../test-store.ts";
import { registerHandlers } from "../wa/handlers.ts";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { viewPdf } from "./foreground.ts";
import { App } from "./app.tsx";
import { AppStoreProvider, createAppStore } from "./state.tsx";
import { ThemeProvider } from "./theme.tsx";

const { dir, freshStore } = tempStores("wa-editor");
const jid = "101@s.whatsapp.net";
const other = "202@s.whatsapp.net";
let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; });

function witnessedDraft(witness: string): string {
  const path = readFileSync(witness, "utf8").trim();
  expect(path).toMatch(/^\/tmp\/wa-edit-[a-f0-9-]{36}\.txt$/);
  return path;
}

async function setup(name: string) {
  const { db, store: queries } = freshStore(name);
  queries.upsertChat({ jid, name: "One", is_group: 0 });
  queries.upsertChat({ jid: other, name: "Two", is_group: 0 });
  const [store, setStore, helpers] = createAppStore(queries);
  helpers.hydrate();
  helpers.selectChat(jid);
  helpers.setConnection({ status: "connected" });
  helpers.setMode("insert");
  helpers.setFocusZone("input");
  let sock: WASocket | null = null;
  function connect(sendMessage: WASocket["sendMessage"], account = "303@s.whatsapp.net") {
    const ev = new EventEmitter();
    sock = { ev, user: { id: account }, sendMessage, readMessages: async () => {}, presenceSubscribe: async () => {} } as unknown as WASocket;
    registerHandlers(sock, queries, helpers.createBridge());
    helpers.setConnection({ status: "connected" });
    return ev;
  }
  const resumed = Promise.withResolvers<void>();
  let suspended = false;
  const renderer = {
    suspend() { suspended = true; },
    resume() { suspended = false; resumed.resolve(); },
  };
  let prepareToQuit: () => Promise<string> = async () => { throw Error("No shutdown handler"); };
  const ui = await testRender(() => (
    <AppStoreProvider store={store} setStore={setStore} helpers={helpers}>
      <ThemeProvider>
        <App queries={queries} getSock={() => sock} getRenderer={() => renderer} onQuit={() => {}}
          registerShutdown={handler => { prepareToQuit = handler; }} />
      </ThemeProvider>
    </AppStoreProvider>
  ), { width: 120, height: 30 });
  cleanup = () => { ui.renderer.destroy(); closeDb(db); };
  async function frame() {
    await ui.renderOnce();
    return ui.captureCharFrame();
  }
  await frame();
  async function edit(command: string, during?: () => void) {
    const previous = process.env.EDITOR;
    try {
      process.env.EDITOR = command;
      ui.mockInput.pressKey("g", { ctrl: true });
      if (during) {
        await Promise.resolve();
        expect(suspended).toBe(true);
        during();
      }
      await resumed.promise;
      return await frame();
    } finally {
      if (previous === undefined) delete process.env.EDITOR;
      else process.env.EDITOR = previous;
    }
  }
  return { input: ui.mockInput, frame, connect, store, helpers, queries, edit, prepareToQuit, suspended: () => suspended };
}

it("shows a missing connection without clearing the input", async () => {
  const { input, frame } = await setup("offline.db");
  await input.typeText("keep this");
  input.pressEnter();
  const screen = await frame();
  expect(screen).toContain("keep this");
  expect(screen).toContain("Message not sent");
});

it("restores rejected text with a visible error", async () => {
  const { input, frame, connect } = await setup("reject.db");
  connect(async () => { throw new Error("offline"); });
  await input.typeText("my draft");
  input.pressEnter();
  await frame();
  const screen = await frame();
  expect(screen).toContain("Message not sent: offline");
  expect(screen).toContain("my draft");
});

it("keeps late failures in the original chat without overwriting newer text", async () => {
  const { input, frame, connect, helpers } = await setup("late.db");
  const pending = Promise.withResolvers<never>();
  connect(() => pending.promise);
  await input.typeText("first draft");
  input.pressEnter();
  await input.typeText("new draft");
  pending.reject(new Error("offline"));
  await frame();
  expect(await frame()).toContain("new draft");
  helpers.selectChat(other);
  expect(await frame()).not.toContain("restore unsent");
  helpers.selectChat(jid);
  expect(await frame()).toContain("restore unsent");
  const sent: unknown[] = [];
  connect(async (_, content) => { sent.push(content); return undefined; });
  input.pressEnter();
  await frame();
  input.pressEnter();
  expect(await frame()).toContain("first draft");
  expect(sent).toEqual([{ text: "new draft" }]);
});

it("does not put a late failure into another chat", async () => {
  const { input, frame, connect, helpers } = await setup("other.db");
  const pending = Promise.withResolvers<never>();
  connect(() => pending.promise);
  await input.typeText("private draft");
  input.pressEnter();
  await frame();
  helpers.selectChat(other);
  pending.reject(new Error("offline"));
  await frame();
  expect(await frame()).not.toContain("private draft");
  helpers.selectChat(jid);
  input.pressEnter();
  expect(await frame()).toContain("private draft");
});

it("keeps a failure recoverable when an editor saves a newer message", async () => {
  const { input, frame, connect, edit } = await setup("overlap.db");
  const pending = Promise.withResolvers<never>();
  connect(() => pending.promise);
  await input.typeText("older");
  input.pressEnter();
  await frame();
  const screen = await edit(`sh -c 'echo newer > "$1"' editor`, () => {
    pending.reject(new Error("offline"));
  });
  expect(screen).toContain("newer");
  expect(screen).toContain("restore unsent");
  connect(async () => ({ key: { id: "newer" } }));
  input.pressEnter();
  await frame();
  input.pressEnter();
  expect(await frame()).toContain("older");
});

it("keeps the original draft on close without saving", async () => {
  const { input, edit } = await setup("cancel.db");
  await input.typeText("keep this");
  expect(await edit("true")).toContain("keep this");
});

it("ignores a partial write on editor crash and reports it", async () => {
  const { input, edit } = await setup("crash.db");
  await input.typeText("keep this");
  const witness = join(dir, "crash-path");
  const screen = await edit(`sh -c 'echo partial > "$1"; echo "$1" > "${witness}"; exit 1' editor`);
  const path = witnessedDraft(witness);
  if (existsSync(path)) unlinkSync(path);
  expect(screen).toContain("keep this");
  expect(screen).toContain("Editor failed");
});

it("processes incoming messages during editing and delivers via the replacement socket", async () => {
  const { input, frame, connect, store, helpers, queries, edit } = await setup("reconnect.db");
  const sent: unknown[] = [];
  const old = connect(async () => { throw new Error("stale socket"); });
  const key = { remoteJid: jid, id: "outgoing", fromMe: true };
  const screen = await edit(`sh -c 'echo saved > "$1"' editor`, () => {
    old.emit("messages.upsert", { type: "append", messages: [{
      key: { remoteJid: jid, id: "incoming", fromMe: false },
      messageTimestamp: 1, message: { conversation: "hello" },
    }] });
    expect(store.messages[jid]?.[0]?.text).toBe("hello");
    helpers.setConnection({ status: "reconnecting", reconnectAttempt: 1 });
    const next = connect(async (to, content) => {
      sent.push([to, content]);
      if (!("text" in content)) throw new Error("Expected text");
      next.emit("messages.upsert", { type: "append", messages: [{
        key, messageTimestamp: 2, message: { conversation: content.text }, status: 2,
      }] });
      next.emit("messages.update", [{ key, update: { status: 3 } }]);
      return { key };
    });
  });
  expect(screen).toContain("saved");
  input.pressEnter();
  await frame();
  expect(sent).toEqual([[jid, { text: "saved" }]]);
  expect(queries.getMessage(key.id)?.status).toBe(3);
  expect(await frame()).toContain("✓✓");
});

it("hands the PDF viewer a literal path and resumes after exit", async () => {
  const calls: string[] = [];
  const renderer = { suspend() { calls.push("suspend"); }, resume() { calls.push("resume"); } };
  const path = "/tmp/a $HOME; document.pdf";
  writeFileSync(join(dir, "phosphor"), `#!/bin/sh
    test "$#" = 1 && test "$1" = "$EXPECTED"
  `, { mode: 0o700 });
  const viewing = viewPdf(renderer, path, { ...process.env, PATH: dir, EXPECTED: path });
  await Promise.resolve();
  expect(calls).toEqual(["suspend"]);
  await viewing;
  expect(calls).toEqual(["suspend", "resume"]);
  await expect(viewPdf(renderer, path, { ...process.env, PATH: dir, EXPECTED: "other" }))
    .rejects.toThrow("code 1");
  expect(calls).toEqual(["suspend", "resume", "suspend", "resume"]);
});

it("keeps restored text with its chat even when rejection precedes the switch", async () => {
  const { input, frame, helpers, connect } = await setup("isolation.db");
  connect(async () => { throw Error("offline"); });
  await input.typeText("SECRET");
  input.pressEnter();
  await frame();
  expect(await frame()).toContain("SECRET");
  helpers.selectChat(other);
  expect(await frame()).not.toContain("SECRET");
  const sent: unknown[] = [];
  connect(async (to, msg) => { sent.push([to, msg]); return undefined; });
  input.pressEnter();
  await frame();
  expect(sent).toEqual([]);
  await input.typeText("second draft");
  helpers.selectChat(jid);
  expect(await frame()).toContain("SECRET");
  helpers.selectChat(other);
  expect(await frame()).toContain("second draft");
});

it("keeps an editor save private when an earlier send fails after switching chats", async () => {
  const { input, frame, helpers, connect, edit } = await setup("private.db");
  const pending = Promise.withResolvers<never>();
  connect(() => pending.promise);
  await input.typeText("pending");
  input.pressEnter();
  await frame();
  expect(await edit(`sh -c 'echo PRIVATE > "$1"' editor`)).toContain("PRIVATE");
  helpers.selectChat(other);
  pending.reject(Error("offline"));
  await frame();
  expect(await frame()).not.toContain("PRIVATE");
  const sent: unknown[] = [];
  connect(async (to, msg) => { sent.push([to, msg]); return undefined; });
  input.pressEnter();
  await frame();
  expect(sent).toEqual([]);
  helpers.selectChat(jid);
  expect(await frame()).toContain("PRIVATE");
  expect(await frame()).toContain("restore unsent");
});

it("reports the saved private file instead of deleting it after logout", async () => {
  const { helpers, input, edit, frame } = await setup("logout.db");
  await input.typeText("original");
  const witness = join(dir, "logout-path");
  const screen = await edit(`sh -c 'echo LASTSAVE > "$1"; echo "$1" > "${witness}"' editor`, () => {
    helpers.setConnection({ status: "disconnected" });
  });
  const path = witnessedDraft(witness);
  try {
    expect(screen).toContain(path);
    expect(readFileSync(path, "utf8")).toBe("LASTSAVE\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    helpers.setConnection({ status: "connected" });
    expect(await frame()).not.toContain("LASTSAVE");
  } finally {
    if (existsSync(path)) unlinkSync(path);
  }
});

it("waits for the editor and includes the final save path in the automatic quit message", async () => {
  const { edit, prepareToQuit, suspended } = await setup("shutdown.db");
  const witness = join(dir, "quit-path");
  let closing: Promise<string> | undefined;
  let activeAtQuit = true;
  await edit(`sh -c 'echo SAVED > "$1"; echo "$1" > "${witness}"' editor`, () => {
    closing = prepareToQuit().then(message => {
      activeAtQuit = suspended();
      return message;
    });
  });
  const message = await closing;
  const path = witnessedDraft(witness);
  try {
    expect(activeAtQuit).toBe(false);
    expect(message).toContain(path);
    expect(readFileSync(path, "utf8")).toBe("SAVED\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  } finally {
    if (existsSync(path)) unlinkSync(path);
  }
});

it("refuses Enter between a selection change and mounting the new chat input", async () => {
  const { input, frame, helpers, connect } = await setup("transition.db");
  const sent: unknown[] = [];
  connect(async (to, msg) => { sent.push([to, msg]); return undefined; });
  await input.typeText("private");
  batch(() => {
    helpers.selectChat(other);
    input.pressEnter();
  });
  expect(await frame()).toContain("Message not sent: chat changed");
  expect(sent).toEqual([]);
  helpers.selectChat(jid);
  expect(await frame()).toContain("private");
});

it.each([true, false])("keeps files with drafts after a different chat sends (reuses File 1: %s)", async reuse => {
  const { input, frame, helpers, connect } = await setup(`files-${reuse}.db`);
  const alpha = Promise.withResolvers<string>();
  let caption: string | undefined;
  const bravo = Promise.withResolvers<string>();
  connect(async (to, msg) => {
    if (to === jid && "document" in msg) caption = msg.caption;
    const name = "document" in msg ? msg.fileName : "text instead of file";
    (to === jid ? alpha : bravo).resolve(name ?? "");
    return undefined;
  });
  async function drop(name: string) {
    const path = join(dir, name);
    writeFileSync(path, name);
    await input.pasteBracketedText(path);
    await frame();
  }
  await drop("A.txt");
  await input.typeText("ALPHA");
  helpers.selectChat(other);
  await frame();
  await drop("B.txt");
  input.pressEnter();
  await frame();
  expect(await bravo.promise).toBe("B.txt");
  if (reuse) await drop("PRIVATE.txt");
  helpers.selectChat(jid);
  await frame();
  input.pressEnter();
  expect(await alpha.promise).toBe("A.txt");
  expect(caption).toBe("ALPHA");
});

it("refuses an attachment belonging to a replaced account", async () => {
  const { input, frame, connect } = await setup("account.db");
  const sent: unknown[] = [];
  const send: WASocket["sendMessage"] = async (_, msg) => { sent.push(msg); return undefined; };
  connect(send);
  const path = join(dir, "ALPHA.txt");
  writeFileSync(path, "private");
  await input.pasteBracketedText(path);
  await frame();
  connect(send, "404@s.whatsapp.net");
  input.pressEnter();
  expect(await frame()).toContain("missing attachment");
  expect(sent).toEqual([]);
});

it("keeps the caption and refuses missing files and unbound labels", async () => {
  const { input, frame, connect, helpers } = await setup("missing.db");
  const sent: unknown[] = [];
  connect(async (_, msg) => { sent.push(msg); return undefined; });
  const path = join(dir, "removed.txt");
  writeFileSync(path, "gone");
  await input.pasteBracketedText(path);
  await frame();
  await input.typeText("caption");
  unlinkSync(path);
  input.pressEnter();
  expect(await frame()).toContain("missing attachment");
  expect(await frame()).toContain("caption");
  writeFileSync(path, "private again");
  helpers.setConnection({ status: "disconnected" });
  await frame();
  connect(async (_, msg) => { sent.push(msg); return undefined; }, "404@s.whatsapp.net");
  helpers.selectChat(other);
  helpers.clearToast();
  await frame();
  await input.typeText("[File 1] other");
  input.pressEnter();
  expect(await frame()).toContain("missing attachment");
  expect(await frame()).toContain("[File 1] other");
  expect(sent).toEqual([]);
});
