import { spawn } from "node:child_process";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

export class NixError extends Data.TaggedError("NixError")<{
  readonly message: string;
  readonly command: string;
}> {}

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
                message: `${command} exited with ${code}: ${stderr.trim().split("\n").slice(-15).join("\n")}`,
                command: [command, ...args].join(" "),
              }),
            ),
      ),
    );
    child.stdin.end(options.input ?? "");
    return Effect.sync(() => child.kill());
  });
