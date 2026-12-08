/**
 * A reader that stops early (`orchid docs check | head -1`) closes the pipe while orchid still has
 * output to write. Node reports that as an EPIPE `error` event on the stream, and with no listener
 * the process dies with a stack trace (#271). A closed reader means nobody wants the rest of the
 * output, so the command ends quietly, the same as a Unix tool killed by SIGPIPE but without the
 * noise. Any other stream error is rethrown, so it still surfaces as before.
 */
type ErrorStream = { on(event: "error", listener: (err: NodeJS.ErrnoException) => void): unknown };

export function endQuietlyOnClosedPipe(streams: ErrorStream[], exit: (code: number) => void): void {
  for (const stream of streams) {
    stream.on("error", (err) => {
      if (err.code === "EPIPE") exit(0);
      else throw err;
    });
  }
}
