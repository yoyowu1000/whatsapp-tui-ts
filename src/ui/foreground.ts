import { spawn, type SpawnOptions } from "child_process";

type ForegroundRenderer = { suspend(): void; resume(): void };

/** PATH with Homebrew first, so editors and viewers resolve from a GUI-launched shell too. */
export function toolEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}` };
}

/**
 * Hand the terminal to a full-screen program ($EDITOR, phosphor) and resolve
 * when it exits.
 *
 * The wait must not block the event loop. A synchronous `execSync` froze the
 * whole process while the program was open, so Baileys could not answer
 * WhatsApp's keepalive pings; the server dropped the connection (408
 * "Connection was lost") and a message sent right after returning was lost.
 *
 * `renderer.suspend()` pauses stdin and leaves raw mode. Keep stdin paused
 * while the child runs: the event loop is live now, so a flowing stdin would
 * let this process read keys and pastes meant for the child.
 */
export async function runInForeground(
  renderer: ForegroundRenderer,
  command: string,
  args: string[],
  options: Pick<SpawnOptions, "shell" | "env"> = {},
): Promise<void> {
  renderer.suspend();
  try {
    process.stdout.write("\x1b[?25h");
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, { stdio: "inherit", env: toolEnv(), ...options });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`${command} exited with ${signal ?? `code ${code}`}`));
      });
    });
  } finally {
    renderer.resume();
  }
}

/** Pass sender-derived paths as a single literal argument, never shell text. */
export function viewPdf(
  renderer: ForegroundRenderer,
  path: string,
  env = toolEnv(),
): Promise<void> {
  return runInForeground(renderer, "phosphor", [path], { env });
}
