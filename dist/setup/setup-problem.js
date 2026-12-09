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
