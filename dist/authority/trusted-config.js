import path from "node:path";
const baselines = new Map();
/** A checkout by its resolved root: the daemon and the CLI it runs for the owner (runAsOwner) both name it by the project root. */
const keyOf = (root) => path.resolve(root);
/** Register the owner-approved config for the checkout at `root`; returns the function that takes it away again. */
export function trustConfigOf(root, baseline) {
    const at = keyOf(root);
    baselines.set(at, baseline);
    return () => {
        if (baselines.get(at) === baseline)
            baselines.delete(at);
    };
}
/** The owner-approved config for `root` while a watch over it runs in this process; undefined when none does. */
export function trustedConfig(root) {
    return baselines.get(keyOf(root))?.();
}
