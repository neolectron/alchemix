import { spawn } from "node:child_process";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

export class NixError extends Data.TaggedError("NixError")<{
  readonly message: string;
  readonly command: string;
}> {}

/**
 * Every `error:` line (the cause, e.g. `Cannot build …`, can sit far above a
 * long build log), then the last lines of stderr.
 */
const summarize = (command: string, code: number | null, stderr: string) => {
  const lines = stderr.trim().split("\n");
  const errors = lines.filter((l) => /^\s*error:/.test(l)).map((l) => l.trim());
  const tail = lines.slice(-15);
  const head = errors.filter((e) => !tail.some((t) => t.trim() === e));
  return `${command} exited with ${code}: ${[...head, ...tail].join("\n")}`;
};

/** Runs a command, feeding `input` on stdin, and returns its stdout. */
export const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: { input?: string; env?: Record<string, string> } = {},
) =>
  Effect.callback<string, NixError>((resume) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) =>
      resume(Effect.fail(new NixError({ message: e.message, command }))),
    );
    child.on("close", (code) =>
      resume(
        code === 0
          ? Effect.succeed(stdout)
          : Effect.fail(
              new NixError({
                message: summarize(command, code, stderr),
                command: [command, ...args].join(" "),
              }),
            ),
      ),
    );
    child.stdin.end(options.input ?? "");
    return Effect.sync(() => child.kill());
  });
