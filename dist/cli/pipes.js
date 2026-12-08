/** The exit code of a command whose output pipe closed: 128 + SIGPIPE (13), as the shell reports it. */
export const CLOSED_PIPE_EXIT = 141;
/** A command: a closed output pipe ends it with CLOSED_PIPE_EXIT. */
export function endOnClosedPipe(streams, exit) {
    for (const stream of streams) {
        stream.on("error", (err) => {
            if (err.code === "EPIPE")
                exit(CLOSED_PIPE_EXIT);
            else
                throw err;
        });
    }
}
/** The daemon: a closed output pipe is swallowed and reported once per stream; the process keeps running. */
export function keepRunningOnClosedPipe(streams, closed) {
    for (const stream of streams) {
        let told = false;
        stream.on("error", (err) => {
            if (err.code !== "EPIPE")
                throw err;
            if (!told)
                closed(stream);
            told = true;
        });
    }
}
/** Whether the command line runs the daemon (`orchid supervise`, with or without the keeper). */
export function runsDaemon(argv) {
    return argv.find((a) => !a.startsWith("-")) === "supervise";
}
