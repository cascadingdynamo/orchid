/**
 * Two ends of `orchid supervise` that a restart would only repeat, as opposed to a crash that a
 * restart may clear (#303 review, round 4; #489):
 *
 * - SetupProblem (EXIT_CONFIG, 78): something only the owner can fix in the setup: a secrets file
 *   Orchid must not read, missing Discord values, a projects file that is missing or wrong, a
 *   project with no commits yet, no git name and email.
 * - StartProblem (EXIT_START, 70): a start that can't work on this machine as it is: the agent CLI
 *   missing, no Claude login.
 *
 * The keeper restarts neither (it still rolls back an update that just applied and then fails to
 * start), and a service unit with `RestartPreventExitStatus=78 70` keeps systemd from restarting
 * them (docs/guide/updates.md#running-orchid-as-a-service). Every other failure, at start or later,
 * is a crash: the keeper restarts it, waiting longer each time.
 */
/** EX_CONFIG from sysexits.h: a configuration error. */
export const EXIT_CONFIG = 78;
export class SetupProblem extends Error {
    constructor(message) {
        super(message);
        this.name = "SetupProblem";
    }
}
/** EX_SOFTWARE from sysexits.h: `orchid supervise` can't start on this machine as it is. */
export const EXIT_START = 70;
/** A failure to start that stays until the owner changes the machine (see above): never a passing one. */
export class StartProblem extends Error {
    constructor(message) {
        super(message);
        this.name = "StartProblem";
    }
}
