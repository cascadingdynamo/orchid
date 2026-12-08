export function endQuietlyOnClosedPipe(streams, exit) {
    for (const stream of streams) {
        stream.on("error", (err) => {
            if (err.code === "EPIPE")
                exit(0);
            else
                throw err;
        });
    }
}
