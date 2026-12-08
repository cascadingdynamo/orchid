import { statSync } from "node:fs";
import { listenAddress, readDashboardSettings, servedHosts } from "./dashboard-settings.js";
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
    let applied = "";
    let seen = "";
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
        const plan = hostPlan(readDashboardSettings(o.settingsFile));
        const want = JSON.stringify(plan ?? null);
        if (want === applied)
            return;
        applied = want;
        if (server) {
            await closeNow(server);
            server = undefined;
            if (!plan)
                o.log("Dashboard off.");
        }
        if (!plan || stopped)
            return;
        if (plan.refused)
            o.log(plan.refused);
        try {
            server = await o.start(plan);
            o.log(plan.host === "127.0.0.1" ? `Dashboard on http://127.0.0.1:${plan.port}` : `Dashboard shared on your network at ${plan.host}:${plan.port}; other devices sign in with the access key.`);
        }
        catch (err) {
            o.log(`The dashboard could not start on port ${plan.port}: ${err.message}`);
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
