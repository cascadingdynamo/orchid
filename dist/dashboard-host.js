import { statSync } from "node:fs";
import { DEFAULT_SETTINGS, listenAddress, loadDashboardSettings, servedHosts } from "./dashboard-settings.js";
/** The plan the setting asks for, or undefined when it is off; `refused` says why it stays on this machine. */
export function hostPlan(s) {
    if (!s.on)
        return undefined;
    const { host, refused } = listenAddress(s);
    return { port: s.port, host, allowHosts: servedHosts(s), ...(s.key ? { accessKey: s.key } : {}), ...(refused ? { refused } : {}) };
}
/** Close a server and every connection it holds, so "off" means off for open tabs too. */
export function closeNow(server) {
    return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
    });
}
export function followDashboardSetting(o) {
    let server;
    /** The plan the running page was started with ("null": none runs). Set only once a start worked. */
    let applied = "null";
    let seen = "";
    let lastError = "";
    let chain = Promise.resolve();
    let stopped = false;
    const apply = async (force) => {
        let stamp = "missing";
        try {
            const st = statSync(o.settingsFile);
            stamp = `${st.mtimeMs}:${st.size}`;
        }
        catch {
            // No file: the defaults, off.
        }
        if (!force && stamp === seen)
            return;
        seen = stamp;
        const read = loadDashboardSettings(o.settingsFile);
        if (read.state === "unreadable") {
            // A file that is there but does not parse (most often a read while it is being rewritten in
            // place) never turns the page off: the plan stays, and the next look reads it again.
            seen = "";
            return;
        }
        const plan = hostPlan(read.state === "ok" ? read.settings : { ...DEFAULT_SETTINGS });
        const want = JSON.stringify(plan ?? null);
        if (want === applied)
            return;
        if (server) {
            await closeNow(server);
            server = undefined;
            applied = "null";
            if (!plan)
                o.log("Dashboard off.");
        }
        if (!plan) {
            applied = "null";
            lastError = "";
            return;
        }
        if (stopped)
            return;
        try {
            server = await o.start(plan);
            applied = want;
            lastError = "";
            if (plan.refused)
                o.log(plan.refused);
            o.log(plan.host === "127.0.0.1" ? `Dashboard on http://127.0.0.1:${plan.port}` : `Dashboard shared on your network at ${plan.host}:${plan.port}; other devices sign in with the access key.`);
        }
        catch (err) {
            // Tried again at the next look (the port may come free); said once per reason, not every time.
            seen = "";
            const line = `The dashboard could not start on port ${plan.port}: ${err.message}`;
            if (line !== lastError)
                o.log(line);
            lastError = line;
        }
    };
    const run = (force) => (chain = chain.then(() => apply(force)).catch((err) => o.log(`Dashboard setting: ${err.message}`)));
    const timer = setInterval(() => void run(false), o.pollMs ?? 2000);
    timer.unref();
    return {
        check: () => run(true),
        stop: async () => {
            stopped = true;
            clearInterval(timer);
            await chain;
            if (server)
                await closeNow(server);
            server = undefined;
        },
    };
}
