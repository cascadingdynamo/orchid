# Changelog

## 0.6.1 - 2026-12-11

### Fixed

- Resolve the base branch once instead of assuming main (#497) (#513) (fa9abd7)
- **ledger:** Owner override yes counts only for the commit it was asked about (#477) (d1ea4dd)
- **sandbox:** Hide the owner's sockets in the shared temp and runtime folders (#536) (#546) (266a7d9)
- **sandbox:** The orchestrator can't reach workers' sockets in short projects (#482) (b63654e)
- A watch-only daemon holds itself open until stopped (#515) (#528) (60cb426)
- **ci:** Only the latest result of each check counts (#479) (b7ec731)
- Owner decisions apply only for the owner's own authority; a forged one is put back whole (#506) (21b7550)
- The /proc rule decides by name before the glob cap and link checks (#447) (#492) (2c158f1)
- A part no runner took behind a joined check is rerun once, not CI failed (#527) (#530) (f9d4f57)
- **streams:** Real-conflict detection reads the merge's own drivers and generated paths (#473, #475) (#486) (a08fd79)
- A worker's temp folder always leaves room for the sandbox's sockets (#510) (540e140)
- A cause in the machine holds work under one hold, not failed retries (#518) (ac5ff91)
- Supervise keeps its running-dir record in its own user folder and never takes another Orchid's (#495) (#499) (661a46d)
- **streams:** The place rule refuses a place holding another live stream's place (#410) (#485) (9c0ad93)
- **ledger:** Lease waiters take turns, so a busy holder can't starve them (#549) (#555) (33055e7)
- A repeated stop signal no longer kills supervise mid-stop (#517) (#523) (b320697)
- **authority:** Protect the roadmap where the config puts it (#487) (ab6e3d4)
- Read replaceable project files as regular files only (#514) (#522) (e49eaa5)
- The terminal tells a no-Discord owner each question and how to answer it (#503) (c7b54eb)
- The orchestrator prompt follows the owner's interface and the judge's own program lists (#505) (1b407e3)
- **git:** An empty sandbox alternates placeholder no longer blocks git in clones (#537) (#573) (bb8bb87)
- **backup:** Index copies keep their age, so git sees same-size edits (#586) (#587) (3ab43d8)

## 0.6.0 - 2026-12-10

### Added

- Working hours, and Maintenance as the name for roadmap-done Idle (#426) (2502a04)
- Finish before starting: integration pressure slows only the new work that worsens it (#427) (1538d0f)
- **models:** Models per role with floors for critical work, recorded and shown (#256) (#276) (316438d)
- Shared foundations are announced to the work they reach, land first, and batches keep to one tier (#339 P7, P9) (#452) (311d9a7)
- Costly CI waits for a landing candidate; Orchid cancels its own superseded runs by commit (#339 P4, P5) (#445) (da51222)
- Findings keep their tests, round 3 turns to the class, boundary plans name their class (#339 P2, P3, P1) (#449) (67a95c8)
- A required job no runner took is rerun once, then shown as an infrastructure blocker (#260) (#460) (4e4ff7a)
- **streams:** Orchid next offers one finish action for a stuck PR (#428) (#466) (6f338f5)
- **streams:** Real conflicts between Orchid's own PRs hold work, shared files alone don't (#429) (#469) (c855f96)
- A clean, unrelated main merge keeps the passed pre-merge review (#339 P6) (#467) (b99f062)

### Fixed

- **db:** Every transaction goes through one counted entry point (#406) (82dab34)
- **daemon:** Socket paths fit the host's limit (#387) (8440a30)
- **jobs:** One rule decides whether Orchid runs on CI (#409) (516dffd)
- Caches answer only while their inputs are unchanged (#324) (#369) (f2d5745)
- **streams:** The owner watch revives a stream only by the place and branch rule (#400) (426446c)
- **sandbox:** Workers can't read the owner's other projects (#408) (0b47023)
- **git:** Every git process is timed and checked (#382) (fee589b)
- **authority:** Protected paths follow symlinks, match case, and cover Grep/Glob and glob words (#226) (#230) (ff813b9)
- **git:** One read of the owner's git config per answer, one for every place without an includeIf (#437) (#441) (8a21a81)
- **backup:** Never snapshot Orchid's own folder, whatever .gitignore says (#457) (#458) (c8ac997)
- **db:** A write waits while other writers keep committing (#438) (#443) (3c01c22)
- **streams:** Finishing floor cut once, wait records age by land passes (#434) (#459) (64ea693)
- **streams:** A job Orchid cancelled reads as Orchid's cancellation while another check still runs (#461) (#468) (0f93874)
- Generated files stop conflicting: derived decisions index, rebuilt dist-only merges (#329, #339 P8) (#463) (86211d6)
- A first run with no commits or no git identity says what to run (#489) (#493) (ca87429)
- **update:** Act on an update record only while it's current (#488) (#529) (68e6075)

### Performance

- **authority:** One look at the disk per decision, each path read once (#442) (#450) (2ae7609)

## 0.5.3 - 2026-12-09

### Fixed

- **streams:** One place and branch rule for every stream write; diagnostics only read (#332) (#372) (c431c1e)

## 0.5.2 - 2026-12-09

### Fixed

- **tests:** Host- and load-independent tests, with a time budget guard (#354, #218, #336, #344, #320, #193) (#356) (06473db)
- **git:** A failed git read is a failure, never 'nothing changed' (#322, #307) (#359) (ff7736a)
- **tests:** Hook timeouts follow the time budget (#373) (4c6d5fe)

## 0.5.1 - 2026-12-09

### Fixed

- **git:** Keep agent-controlled git config out of Orchid's git (#228, #239, #240) (#283) (9a2b0d5)
- **review:** Every area that feeds a security decision is held before merge (#340) (#349) (636a2b2)
- **authority:** Identity and lane come from Orchid's records, not the caller (#318, #309, #315) (#351) (407e044)
- **git:** The daemon never acts through what agents control (#201, #237, #273, #306, #333, #341) (#352) (7279dd6)
- **tests:** The isolation guard covers the main checkout from any worktree (#358) (af96e57)

## 0.5.0 - 2026-12-09

### Added

- **context:** Bounded initial context for fresh sessions (#277) (0350dc2)
- **supervisor:** One session per worker with its own sandbox and socket (#234) (1621efd)
- Approve once: goal with its tasks, fix follow-ups, one high-risk approval, high risk defined (D1–D4) (#301) (27bd449)

### Fixed

- **adopt:** Draft only what the project's evidence supports (#262) (3c74c08)
- Worker starts, release takeover messages, plan pieces and bug-report lanes (#282) (f15f8e0)
- I/O robustness: CRLF project text, share scanning, closed output pipes (#288) (0aa75df)
- Ledger and harness batch: shared opener for the lock copy, typed gate names, no per-stream scans, defensive row parse (#323) (5d50769)
- **skills:** Skills work in supervised sessions without wider powers (#296) (cb4c30f)
- Merge holds and done gates fail closed on a failed diff; place the reviewer claim (#308) (e8ac06e)
- Dashboard private files, wrong-key holds on shutdown, release-tree sweep race (#303) (8da8312)
- Exact file identity and per-worker test temp folders (Windows red on main) (#338) (201753a)

### Performance

- **backup:** Fewer git processes per judged command and per launch (#312) (252f78f)

## 0.4.0 - 2026-12-08

### Breaking

- **usage:** Pacing off switch, higher hard limit, spend-until-reset, and naming what holds work back (#232) (#245) (29e9430)

### Added

- **docs:** Warn when an area is more than three reads from the entry file (#101) (#207) (3d096c8)
- **measure:** Harness measurement tooling and task fixtures (#107, part A) (#214) (c13d2f5)
- **spikes:** Short exploration tasks that never land, with shared artifacts (#136) (#212) (ee1d1f5)
- **billing:** API billing with a monthly spending budget (#142) (#215) (732fd74)
- **dashboard:** Optional LAN dashboard with login and an off switch (#163) (#236) (563604c)

### Fixed

- **account:** Supervisors under the daemon reach the account database (#216) (#220) (3179c4a)
- **macos:** Make the macOS test jobs pass (#217) (#219) (38cfb6c)
- **authority:** Hide a custom account database from agents (#221) (#225) (fe6758e)
- **authority:** Windows long paths, .exe names and system git config (#180) (#183) (9552793)
- **billing:** Close the turn-end spend window, exact tests, plain alerts (#223) (#227) (cf6a14e)
- **share:** Scan stubbed zips with trailing bytes and unknown tar types (#222) (#224) (f441cfb)
- **git:** Keep the no-hooks folder where agents can't write (#184) (#238) (1141150)

## 0.3.0 - 2026-12-08

### Added

- **direction:** Plan from the owner's intent, approved piece by piece (#97) (#205) (1823a95)
- **archive:** List what points at a path before archiving it (#98) (#209) (347d873)
- **docs:** Doc-map areas say what a change hits and doesn't (#100) (#206) (51f70b3)

### Fixed

- **archive:** Refuse case-only name collisions in adopt and archive moves (#99) (#202) (561d9c6)
- **authority:** Git's writes are judged, and a line that runs git is literal-only (#164) (#199) (18853ca)

## 0.2.0 - 2026-12-08

### Added

- **idle:** Orchid stops by itself when the roadmap is done (#172) (630bea6)
- **review:** Independent review before merge for critical areas (#110) (#181) (4483dc8)
- **dashboard:** Redesigned dashboard with owner-only actions (#161, #23) (#189) (085e28b)
- **harness:** Mechanisms earn their place, rules 4–9 (#103) (#192) (ef91e1c)
- **daemon:** Bound socket identity and one-session sandbox plan (#106 steps 1–3) (#194) (439c46f)
- **forge:** Orchid uses a narrow GitHub token from the secrets file (#80) (#200) (ca994ff)

### Fixed

- Windows tests green (#16) (#157) (b86ccaf)
- **release:** Bump every version file and test the bumped tree (#190) (9285246)
- **supervisor:** Timers stop before the ledger closes; tests fail on leaked handles (#178) (#197) (3a8a39a)

## 0.1.0 - 2026-12-08

### Added

- **maintenance:** Budgets and ratchets, spikes, exceptions, sweep, poll, standards (wip, untested) (4327453)
- **maintenance:** Tests, weekly sweep in the daemon, maintenance share in next, handoff redo-better warning (bf9346b)
- **docs:** Doc staleness and size checks after another project (covered code, references, generated sections, verified markers, hubs, orphans, growth) (884d881)
- **setup:** Orchid setup wizard, orchid doctor, secrets file outside repos, install from GitHub (2909684)
- **release:** Versions from commits, configurable per project, and orchid release (d8c3cbf)
- **discord:** Keep channel ids and put Orchid's channels in a category (28b689c)
- Share one Claude account across projects: readings, limits, fair slot shares, cross-project status (6f6b158)
- **identity:** Icons and images in the catalog, search notes for assets and tokens, look tests and screenshots for UI work (001381b)
- **setup:** Offer git init and a first commit; link git installers (014b1ea)
- **update:** Follow release tags, support npm installs, offer new releases as a question (6517d28)
- **setup:** Orchid adopt drafts Orchid for an existing project (b7bdcbb)
- **forge:** GitLab via glab and Gitea/Forgejo via tea beside GitHub; later hosts on the roadmap (c222365)
- **release:** Release.enabled switch; orchid adopt drafts versioning off (95dd86e)
- **docs:** Lean retrieval: descriptions, docs find, section-steered reads, area notes, one decision per file (ce54d46)
- **intake:** Specs for features, foundations and large tasks; acceptance criteria map to tests (6cb5015)
- **gates:** The warn-mode standard: specific warnings at the moment of action, a logged reason to go past, deduped per task and spot (4e79310)
- **review:** Modularity and comment hygiene checks, at the moment of writing and at done (ba692c2)
- **setup:** Principles doc, adopt foundations for the worst spots; docs and decisions for building well (2ac43ed)
- Scheduled jobs, sandboxed streams, skill management, archive-not-delete, recall, decisions as data (b23e10b)
- **schedule:** Forecast usage per limit window and warn days ahead; reserve usage for a job; learn the 5-hour to weekly ratio (f40a269)
- **streams:** Land streams on main only through a PR with green CI (#45) (214e847)
- **adr:** Refuse a second open ADR for one task or topic; add adr amend (22126fe)
- **forge:** Orchid issues show and orchid pr show for agents (9aed2ce)
- **ledger:** One question per decision, owner actions, no silent defaults (7385b0d)
- **discord:** Acknowledge owner messages, Waiting on you, action buttons, links (f691855)
- **git:** Clean up merged branches, archive idle unmerged ones (36552be)
- **streams:** Orchid merges its own finished streams (eccb3ff)
- **discord:** Link issue and PR numbers to their forge pages (b9edc5f)
- **git:** Record every removed branch and restore it with orchid branch restore (012c6fe)
- **streams:** Orchid stream revert opens a PR that undoes a landed stream (6d06e75)
- **discord:** Owner edits, answer links, change answer and notes in windows (d12149c)
- **streams:** A landed revert plans the reverted work again and reopens its issues (fe54543)
- Show the owner the pictures agents look at to check their work (#92) (05e8820)
- OS sandbox for agents, agents act through the daemon, protection against lost work (#93) (5b647a5)
- **pause:** A pause stops all Claude use, from Discord or the terminal, in one project or all (#138) (02bfac9)
- **jobs:** Admit test runs by measured free memory (#150) (#173) (c49b2bb)

### Fixed

- **install:** Use node:sqlite instead of better-sqlite3 so installs never compile (2e0387d)
- **sqlite:** No ExperimentalWarning on Node 22; ci: Windows runs but does not block yet (cb43cf1)
- **sqlite:** A failed rollback never hides the original error (b18748a)
- **setup:** Adopt drafts maxStreams from the lanes' minimum so loadConfig accepts it (55d00a9)
- **doctor:** A bad config is its own line, not a login problem (#20) (7c3d983)
- **setup:** Stop on a bad config before writing; doctor de-duplicates only the Config line (6d8188a)
- **install:** Commit dist/ so npm install -g github:cascadingdynamo/orchid works (3c776cc)
- **update:** Keeper test fails on install, docs avoid naming the removed build script (bdb6787)
- **streams:** Set up a fresh stream worktree once, through the queue, from worktreeSetup (2d87a86)
- **checks:** Code checks skip committed build output (dist/) (f7ee1ba)
- **streams:** Worktree setup claims the worktree, knows a re-added one, and never runs unprepared (c082d24)
- **streams:** A stale or dead setup claim is taken over, waiters name the claimant, stream setup says whose result it is (92678aa)
- **test:** Clear ORCHID_* and sandbox Orchid state for the whole suite (bug #3) (62405fe)
- **streams:** Setup claims get a heartbeat and an id; a holder that was taken over writes nothing and waits (d763e5d)
- **test:** Sandbox HOME, guard the main checkout's ledger, compare canonical paths (90d0d2c)
- **streams:** Narrow the landing config type; document the release CI gate (#45) (5dea372)
- **streams:** Workers may open PRs but not merge them (#45) (e336b7e)
- **streams:** Review fixes for PR-only landing (#45) (48eae08)
- **merge:** Hook allows everyday git, fails closed when too deep; milestone releases pass the CI gate (8c160fc)
- **hooks:** Skip heredoc bodies; check only the project repo; FETCH_HEAD and branch -f main origin/main are syncs (0d326e3)
- **usage:** Stale, reset and refusal-only readings never block for long (6c1f7b2)
- **github:** Never import decision records or epics as tasks (84cb84d)
- **streams:** Area routing never adds work to a finished stream (774aac2)
- **github:** Close an issue only once its work is on main (e8f3c1c)
- **adr:** Fall back to the decision files when the forge cannot list ADRs (52e2bbb)
- **permissions:** Read-only programs, && chains and read-only pipes for agents (9feed36)
- **usage:** Drop stale and future-dated readings before picking each window's newest (25c1710)
- **doctor:** Run claude auth status without the API key variables (#20) (e1cf0cd)
- **forge:** Find a Gitea PR past the first page, and read requested changes (2f2a835)
- **warnings:** Flag only what a branch adds, once, and resolve fixed findings (eb5d113)
- **prepare:** Renew the setup claim while a command runs; treat a corrupt setup record as absent (eaa0885)
- **discord:** Keep re-tagged posts archived, send status only when it changes (8d438fa)
- **shell:** One shell reader for permissions, the landing guard and the delete guard (9dc7c8e)
- **ledger:** Every answer consumer marks it acted on; relays persist across restarts (5b96083)
- **discord:** Keep queued owner messages across restarts (f08bb06)
- **permissions:** Read-only programs take only known-safe options, so GNU abbreviations cannot reach writing ones (e7f3b2b)
- **branches:** Tidy only Orchid's stream branches, never one with an open PR, and never call a branch without commits merged (ea57ab7)
- **record:** Judge landing by the commits a task made, not a red run's branch point (7ec3459)
- **discord:** An owner action runs once; a second press or a re-run after Change answer is refused (50a3d25)
- **discord:** Forget Waiting on you only on Unknown Message; stop tagging deleted posts and back off from archived or forbidden ones (c771c2a)
- **prompt:** Issues close once the work is on main, and Orchid writes the PR's links itself (d0ae996)
- **discord:** Keep the saved owner queue on restart; re-queue first and remove entries only as their turns finish (1fa31fc)
- **permissions:** Refuse rg --hostname-bin, which runs a program (846142a)
- **release:** Commit the CLI entry executable, and keep it so on every build (#90) (f649ed3)
- **cli:** Orchid --version and --help print nothing on stderr outside a git repo (#102) (cf2a1b3)
- Bring the PR 8 audit fixes to main (test-locally guide, plugin skill usage) (#104) (35e6014)
- **streams:** Refuse a place name with a leading dash, or one that is another stream's (60cebca)
- **supervisor:** Every fresh orchid supervise start says why it halted, and never "supervising" (490a3fb)
- **streams:** Stream update --worktree refuses another stream's place too (b6590cb)
- **supervisor:** A resume that cannot run answers with the reason, and limit and pause advice fits the surface (ba3f5a5)
- **daemon:** A call with no role or an unknown role runs as a worker, not the orchestrator (#112) (aca9ba1)
- **doctor:** Suggest worktreeSetup when a lockfile is present and the key is unset (2bb3827)
- **setup:** Blocking checks are a flag on each Check, not a name list (36f5553)
- Every module loads on its own (config defaults move to leaf modules) (#115) (7e04fc9)
- **streams:** Refuse a stream worktree inside the main checkout or another's place (9c756fc)
- **roadmap:** A reference's issue number matches only as a whole token (2a9d8c6)
- **bugs:** Orchid bug add takes plain-text reports of bugs that are not crashes (d8e17bf)
- **supervisor:** #alerts gets a refused sandbox once across restarts, and a halted limit resume says why (3904fea)
- **supervisor:** Every halt posts to chat once across restarts, through halt() (213ad6e)
- **checks:** Match generated-output folders by whole path segment, at any depth (#116) (5ed7b49)
- **bugs:** Plain reports that use an error word stay separate bugs (67df26a)
- **forge:** GitLab's review check reads reviewer states and open threads (#121) (c2995a0)
- **supervisor:** A halt says why on every start, and resume answers with the reason (#128) (c712155)
- Orchid stream notes prints a stream's notes; adopt counts a file tested when a test imports it (#134) (d9abe77)
- SSH remotes pass the FETCH_HEAD check; a reviewer leaves a verifying task alone (#135) (9fac185)
- A warn-mode gate finding no longer hides the blocking self-check (#147) (8bb569c)
- Detect and block a base the forge doesn't confirm (#89) (#148) (873c88b)
- Agents can't write Orchid's own state through tools, links or odd paths (#117) (#149) (26ab8dc)
- A halt counts as told only once the owner has it (#127) (#153) (9543a47)
- **release:** Leave user-listed names out of changelog and release notes (#159) (9e22888)
- **docs:** Working notes are advice; tracked docs always count (#162) (8a27cb4)
- **authority:** Protected paths hold across letter case and git targets (#166) (b6249bb)
- **release:** Tell pending releases apart by PR, not by tag (#175) (e6225dc)
