/**
 * What Orchid says while it runs, as typed events (#544 slice 2, design §2.2). Every line the
 * daemon used to print through one untyped `log` is one of these, so where it goes is decided by
 * what it is, in one place (src/output/sink.ts): the owner's terminal, the activity a window
 * collapses, or supervise.log only.
 */
export {};
