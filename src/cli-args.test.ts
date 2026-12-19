import { describe, expect, it } from "bun:test";
import { parseArgs, USAGE } from "./cli-args.ts";

describe("parseArgs", () => {
  it("opens the app with no arguments", () => {
    expect(parseArgs([])).toEqual({ kind: "tui" });
  });

  it("prints help for --help and -h", () => {
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseArgs(["-h"])).toEqual({ kind: "help" });
  });

  it("prints the version for --version and -v", () => {
    expect(parseArgs(["--version"])).toEqual({ kind: "version" });
    expect(parseArgs(["-v"])).toEqual({ kind: "version" });
  });

  it("starts the REPL for --repl", () => {
    expect(parseArgs(["--repl"])).toEqual({ kind: "repl" });
  });

  it("lets help win over the other options", () => {
    expect(parseArgs(["--repl", "--help"])).toEqual({ kind: "help" });
    expect(parseArgs(["-v", "-h"])).toEqual({ kind: "help" });
  });

  it("rejects an unknown option, naming it and pointing at --help", () => {
    for (const bad of ["--hlep", "-x", "help", "chats", ""]) {
      const action = parseArgs([bad]);
      expect(action.kind).toBe("error");
      if (action.kind !== "error") continue;
      expect(action.message).toContain(`wa: unknown option '${bad}'`);
      expect(action.message).toContain("wa --help");
    }
  });

  it("rejects an unknown option even next to a valid one", () => {
    expect(parseArgs(["--help", "--bogus"]).kind).toBe("error");
    expect(parseArgs(["--repl", "extra"]).kind).toBe("error");
  });
});

describe("USAGE", () => {
  it("lists every supported option and plain wa", () => {
    for (const opt of ["--help", "-h", "--version", "-v", "--repl"]) {
      expect(USAGE).toContain(opt);
    }
    expect(USAGE).toMatch(/^\s+wa\s+Open the app/m);
  });
});
