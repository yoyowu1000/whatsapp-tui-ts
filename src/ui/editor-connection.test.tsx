import { expect, it, afterEach } from "bun:test";
import { EventEmitter } from "node:events";
import { testRender } from "@opentui/solid";
import type { WASocket } from "@whiskeysockets/baileys";
import { closeDb } from "../store/db.ts";
import { tempStores } from "../test-store.ts";
import { registerHandlers } from "../wa/handlers.ts";
import { writeFileSync } from "node:fs";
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
  function connect(sendMessage: WASocket["sendMessage"]) {
    const ev = new EventEmitter();
    sock = { ev, sendMessage, readMessages: async () => {}, presenceSubscribe: async () => {} } as unknown as WASocket;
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
  const ui = await testRender(() => (
    <AppStoreProvider store={store} setStore={setStore} helpers={helpers}>
      <ThemeProvider>
        <App queries={queries} getSock={() => sock} getRenderer={() => renderer} onQuit={() => {}} />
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
  return { input: ui.mockInput, frame, connect, store, helpers, queries, edit };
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
  const screen = await edit(`sh -c 'echo partial > "$1"; exit 1' editor`);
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
