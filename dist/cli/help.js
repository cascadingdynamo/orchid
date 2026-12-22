/** Short summaries only on the first screen. Each command's own --help keeps the details. */
export function groupCommands(program) {
    const group = (heading, summaries) => {
        for (const command of program.commands) {
            const summary = summaries[command.name()];
            if (summary)
                command.helpGroup(heading).summary(summary);
        }
    };
    program.commandsGroup("Daily use").helpCommand("help [command]", "Show details for one command.");
    group("Start here", {
        setup: "Set up a project in this folder.",
        adopt: "Draft a plan for an existing project.",
        doctor: "Check setup and see what to fix.",
        init: "Add Orchid files to a Git repository.",
        supervise: "Run Orchid. For terminal use --no-discord.",
    });
    group("Daily use", {
        status: "See progress and what needs you.",
        question: "List or answer questions.",
        plan: "Review your answers and proposed work.",
        idle: "Hold new work while keeping chat open.",
        pause: "Pause Claude sessions.",
        resume: "Resume after a pause.",
        usage: "Check or adjust usage pacing.",
        dashboard: "Check or open the status page.",
    });
    group("Manage your project", {
        reconcile: "Refresh the list of active sessions.",
        task: "Add, inspect or update work.",
        issues: "Read or import project issues.",
        pr: "Inspect pull requests.",
        github: "Manage issues, milestones and the board.",
        roadmap: "Show goals, progress and future work.",
        stream: "Manage branches of related work.",
        branch: "Clean up or restore branches.",
        next: "See what can start next and why.",
        discord: "Create the Discord channels Orchid uses.",
        update: "Check for or install Orchid updates.",
        purpose: "Read or set the project's purpose.",
        preference: "Set a standing work or communication preference.",
        goal: "Manage goals for a release.",
        release: "Prepare and publish releases.",
        schedule: "Manage scheduled jobs.",
        network: "Manage which hosts agents may reach.",
        archive: "Move files aside or restore them.",
        sandbox: "Run commands in Docker or over SSH.",
        skill: "Manage the project's skills.",
        skills: "See available skills and plugins.",
        actors: "See what runs automatically.",
        undo: "Undo an approved destructive action.",
        restore: "Restore files from a snapshot.",
    });
    group("Agent and development tools", {
        agent: "Register or update agents.",
        spec: "Read the feature specification template.",
        warn: "Inspect warnings and record exceptions.",
        review: "Manage independent reviews and findings.",
        adr: "Record design decisions on GitHub.",
        checkpoint: "Save progress before a fresh session.",
        prompt: "Print the orchestrator's instructions.",
        run: "Queue a command and record its result.",
        hook: "Handle an event from Claude Code.",
        catalog: "Search existing project components.",
        check: "Check changes against project rules.",
        image: "Share a picture in Discord.",
        share: "Share a prototype or report.",
        gates: "Inspect checks required for a task.",
        ci: "Record GitHub CI results.",
        reuse: "Record a search for existing components.",
        bug: "Group reports with the same cause.",
        health: "Check code quality against project limits.",
        ratchet: "Manage limits and exceptions.",
        sweep: "Review recurring maintenance problems.",
        standards: "Run the project's standard checks.",
        docs: "Check or refresh documentation.",
        recall: "Find project knowledge on a topic.",
        decisions: "Search or compare decision records.",
    });
}
