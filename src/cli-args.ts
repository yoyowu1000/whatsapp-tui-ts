// Command-line argument handling for `wa`. Pure, so it can be tested without
// touching the WhatsApp session, data dir or instance lock. index.tsx acts on
// the result before it loads any of that.

export type CliAction =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "repl" }
  | { kind: "tui" }
  | { kind: "error"; message: string };

/** Exit code for a bad command line (the usual shell convention). */
export const EXIT_USAGE = 2;

export const USAGE = `wa - a WhatsApp client for the terminal

Usage:
  wa                 Open the app (shows a QR code to link on first run)
  wa --repl          Start the plain-text REPL instead of the app
  wa -v, --version   Print the version and exit
  wa -h, --help      Print this help and exit
`;

/** Decide what to do from the arguments after the script name. */
export function parseArgs(args: readonly string[]): CliAction {
  const unknown = args.find(
    (a) => !["--help", "-h", "--version", "-v", "--repl"].includes(a),
  );
  if (unknown !== undefined) {
    return {
      kind: "error",
      message: `wa: unknown option '${unknown}'\nRun 'wa --help' to see the options.\n`,
    };
  }
  if (args.includes("--help") || args.includes("-h")) return { kind: "help" };
  if (args.includes("--version") || args.includes("-v")) return { kind: "version" };
  if (args.includes("--repl")) return { kind: "repl" };
  return { kind: "tui" };
}
