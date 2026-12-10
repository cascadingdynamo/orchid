/**
 * A problem with Orchid's setup that only the owner can fix (a secrets file Orchid must not read,
 * missing Discord values), as opposed to a crash that a restart may clear (#303 review, round 4).
 * `orchid supervise` exits with EXIT_CONFIG on one; the keeper does not restart it, and a service
 * unit with `RestartPreventExitStatus=78` keeps systemd from restarting it
 * (docs/guide/updates.md#running-orchid-as-a-service).
 */
/** EX_CONFIG from sysexits.h: a configuration error. */
export const EXIT_CONFIG = 78;
export class SetupProblem extends Error {
    constructor(message) {
        super(message);
        this.name = "SetupProblem";
    }
}
/**
 * EX_SOFTWARE from sysexits.h: `orchid supervise` could not start (a failure before the daemon was
 * up that is not a setup problem: the agent CLI missing, a project's first session that could not
 * be made). The keeper does not restart it, except to roll back an update that just applied (#489:
 * a start that failed left both processes running, silent).
 */
export const EXIT_START = 70;
