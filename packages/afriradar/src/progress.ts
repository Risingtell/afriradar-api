// Shows how far a long read has got, so a slow one never looks stuck. Written to stderr: stdout stays clean for --json and pipes.

type Out = { isTTY?: boolean; write(text: string): unknown };

const LOG_EVERY_MS = 5_000;

/** In a terminal, one line that updates in place; in a log, or for an agent reading the output, a new line at most every five seconds. */
export function progressLine(out: Out = process.stderr, now: () => number = Date.now) {
  let first: { at: number; done: number } | undefined;
  let last = -Infinity;
  let open = false; // the in-place line still needs its newline

  return {
    show(done: number, total: number) {
      const at = now();
      first ??= { at, done };
      if (!out.isTTY && done < total && at - last < LOG_EVERY_MS) return;
      last = at;
      // Paced from the first report on, so the set-up before it does not inflate the estimate.
      const left = done > first.done ? Math.round((((at - first.at) / (done - first.done)) * (total - done)) / 60_000) : 0;
      const line = `read ${done} of ${total} transactions${left ? `, about ${left} min left` : ""}`;
      out.write(out.isTTY ? `\r${line.padEnd(60)}` : `${line}\n`);
      open = out.isTTY === true;
    },
    /** Call when the read ends or fails, so whatever prints next starts on its own line. */
    end() {
      if (open) out.write("\n");
      open = false;
    },
  };
}
