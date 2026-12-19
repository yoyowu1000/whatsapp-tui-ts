// ── Entry Point ─────────────────────────────────────────────────────
//
// Only the argument parser and package.json are imported statically. The app
// (src/main.tsx) creates the data dir on import, so it loads only once the
// arguments say to start WhatsApp; --help, --version and bad options exit
// first. Exit codes 0 and 2 also end bin/wa's restart loop (only 42 restarts).

import pkg from "../package.json";
import { parseArgs, USAGE, EXIT_USAGE } from "./cli-args.ts";

const action = parseArgs(process.argv.slice(2));

if (action.kind === "help") {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (action.kind === "version") {
  console.log(`whatsapp-tui v${pkg.version}`);
  process.exit(0);
}
if (action.kind === "error") {
  process.stderr.write(action.message);
  process.exit(EXIT_USAGE);
}

const { runRepl, runTui } = await import("./main.tsx");

(action.kind === "repl" ? runRepl() : runTui()).catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
