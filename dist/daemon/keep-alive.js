/** The longest delay a Node timer takes (about 24.8 days); it only needs to exist. */
const MAX_DELAY = 2 ** 31 - 1;
export function holdOpen() {
    // A ref'd timer is the cheapest handle that holds the event loop open; it never does anything.
    let timer = setInterval(() => { }, MAX_DELAY);
    let settle;
    const released = new Promise((resolve) => (settle = resolve));
    return {
        get held() {
            return timer !== undefined;
        },
        released,
        release() {
            if (timer === undefined)
                return;
            clearInterval(timer);
            timer = undefined;
            settle();
        },
    };
}
