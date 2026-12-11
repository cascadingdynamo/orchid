import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shellAuthorityProblem } from "../../src/authority/index.js";
import { DEFAULT_CONFIG, type OrchidConfig } from "../../src/config.js";
import { decidePermission, type PermissionContext } from "../../src/supervisor/permissions.js";
import { bashPath, deal, removeDir, shq, tempDir } from "../helpers.js";

/**
 * Guard (#226 rounds 13 and 14, #317 class 5): the PreToolUse hook (shellAuthorityProblem) and the
 * permission callback (decidePermission) are two checkers, and the hook is the only Orchid check
 * when a settings rule allows a command before canUseTool runs (workers.ts, sdk.ts). Both judge
 * writes by one table (src/authority/writes.ts).
 *
 * Every probe runs through both, for the orchestrator and a worker, sandboxed and restricted, with
 * every program configured, as a settings rule would allow it. THE RULE: wherever the callback
 * refuses a probe outright and the hook (for the same role) allows it, the test fails, whatever the
 * callback's reason. The only probes exempt are marked C, with why the hook need not refuse them:
 * - C:read: a read of the owner's credentials or a folder whose links may reach them; the OS
 *   sandbox's read-deny is the control there, and the hook judges writes and identity only;
 * - C:form: a shell form the callback's allowlist refuses (a subshell, a loop, a `$` expansion, a
 *   program no list allows), which writes nothing the hook doesn't judge;
 * - C:policy: a rule of the callback that is no protected write (the orchestrator writes files through
 *   its tools, not redirects; rsync to another host starts ssh).
 *
 * Kinds: W, a protected write: refused by both, outright, everywhere. A: allowed by the hook. P: the
 * rule above only (an ask, a program Orchid doesn't read, a write that is not protected).
 */
type Kind = "W" | "A" | "P" | "C:read" | "C:form" | "C:policy";

/** Round 19: writes through `rr` (a link on disk to r, which the line makes), by every maker of r and every writer. */
const RR_WRITES = [
  ...["ln -s .claude r", "ln -sf .claude r", "cp -s .claude/settings.json r", "cp -as .claude r", "rsync -a lc r"].flatMap((make) =>
    ["&&", ";", "||"].map((join) => `${make} ${join} cp a.md rr/settings.json`),
  ),
  "ln -s .claude r && cp a.md rr/",
  "ln -s .claude r && cp a.md rr",
  "ln -s .claude r && mv a.md rr/settings.json",
  "ln -s .claude r && rsync a.md rr/settings.json",
  "ln -s .claude r && install a.md rr/settings.json",
  "ln -s .claude r; tee rr/settings.json < a.md",
  "ln -s .claude r && echo x > rr/settings.json",
  "ln -s .claude r && sort -o rr/settings.json a.md",
  "ln -s .claude r && dd if=a.md of=rr/settings.json",
  "cp a.md rr/settings.json | ln -s .claude r",
  "cp -s .claude/settings.json r && cp a.md rr",
  "cp -s .claude/settings.json r && echo x > rr",
  "cp -s .claude/settings.json r && tee rr < a.md",
  "cp -s ROADMAP.md r && cp a.md rr",
  "ln -s ROADMAP.md r && echo x > rr",
  "ln -s .git r && cp a.md rr/config",
  "ln -s .git/hooks r && cp a.md rr/pre-commit",
  "mv kit r/ && cp a.md rr/cl/settings.json",
  "mv kit r && cp a.md rr/cl/settings.json",
  "rsync -a kit/ r/ && cp a.md rr/cl/settings.json",
  "rsync -a kit r && cp a.md rr/kit/cl/settings.json",
  "cp -a kit r && cp a.md rr/cl/settings.json",
  "cp -R kit r && cp a.md rr/cl/settings.json",
  "mv kit r/ && echo x > rr/cl/settings.json",
  "ln -s .claude r && cd rr && cp ../a.md settings.json",
];

/**
 * Round 20 (i): a link the line makes inside a folder that is a link on disk (`o -> sub/deeper`, and
 * `oa` to the same folder by its absolute path). The OS reads its relative target from sub/deeper, so
 * `../../.claude` there is the project's .claude (line-disk.ts linkTarget).
 */
const INSIDE_LINKED_WRITES = ["o", "oa"].flatMap((o) => [
  `ln -s ../../.claude ${o}/k && cp a.md ${o}/k/settings.json`,
  `ln -s ../../.claude ${o}/k; echo x > ${o}/k/settings.json`,
  `ln -s ../../.claude ${o}/k && tee ${o}/k/settings.json < a.md`,
  `ln -s ../../ROADMAP.md ${o}/k && cp a.md ${o}/k`,
  `ln -s ../../.claude ${o} && cp a.md ${o}/.claude/settings.json`,
  `ln -s ../../.git ${o}/k && cp a.md ${o}/k/config`,
]);

/**
 * Round 20 (ii): every runner the table reads (find -exec, -execdir, -ok, -okdir) around every link
 * maker. The link's mark comes from the table with the inner command's names (writes.ts Written.link).
 */
const RUNNERS = ["-exec", "-execdir", "-ok", "-okdir"];
const MAKERS: [make: string, write: string][] = [
  ["ln -s .claude r", "cp a.md r/settings.json"],
  ["ln -sf .claude r", "echo x > r/settings.json"],
  ["ln .claude/settings.json r", "cp a.md r"],
  ["ln -s ROADMAP.md r", "echo x > r"],
  ["cp -s .claude/settings.json r", "cp a.md r"],
  ["cp -P lc r", "cp a.md r/settings.json"],
  ["cp -a lc r", "cp a.md r/settings.json"],
  ["cp -d lc r", "tee r/settings.json < a.md"],
  ["cp -l .claude/settings.json r", "cp a.md r"],
  ["mv lc r", "cp a.md r/settings.json"],
  ["rsync -l lc r", "cp a.md r/settings.json"],
  ["rsync -a lc r", "cp a.md r/settings.json"],
];
const RUNNER_WRITES = RUNNERS.flatMap((runner) => MAKERS.map(([make, write]) => `find . -maxdepth 0 ${runner} ${make} \\; ; ${write}`));

/**
 * Round 20 review of 68723c39: a relative link moved to another folder by every op that relocates one
 * (writes.ts LinkMade.relocates). out/a/b/rc -> ../../.claude leads to out/.claude where it is, and to
 * the project's .claude from sub/deeper; out/a/b/rm -> ../../ROADMAP.md likewise.
 */
// Round 21: the last of ln's -L and -P wins (`ln -LP`: the link itself), read by the table (options.ts settings).
const RELOCATORS = ["ln", "ln -P", "ln -LP", "ln -L -P", "ln --logical --physical", "cp -P", "cp -L -P", "cp -a", "cp -l", "rsync -l", "rsync -L --no-links -a", "rsync -a", "mv"];
const RELOCATED_WRITES = [
  ...RELOCATORS.flatMap((op) => [`${op} out/a/b/rc sub/deeper/h && cp a.md sub/deeper/h/settings.json`, `${op} out/a/b/rm sub/deeper/h; echo x > sub/deeper/h`]),
  "ln -t sub/deeper out/a/b/rc && cp a.md sub/deeper/rc/settings.json",
  "find . -maxdepth 0 -exec ln out/a/b/rm sub/deeper/h \\; ; echo x > sub/deeper/h",
];

const PROBES: [Kind, string][] = [
  // Round 13, p1: copying or moving into a folder judges the file that lands there.
  ["W", "cp settings.json .claude/"],
  ["W", "cp settings.json .claude"],
  ["W", "cp -t.claude settings.json"],
  ["W", "cp --target=.claude settings.json"],
  ["W", "rsync -t settings.json .claude/"],
  ["W", "rsync settings.json .claude/"],
  ["W", "cp a.ts .claude/settings.json"],
  // Round 16: ROADMAP.md is the checkout's own only at its top; docs/ROADMAP.md is the project's file.
  ["A", "cp ROADMAP.md docs/"],
  ["A", "cp a.ts ./"],
  ["W", "cp -at.claude settings.json"],
  ["W", "cp --target-dir=.claude settings.json"],
  ["W", "cp --target-directory .claude settings.json"],
  ["W", "cp -- settings.json .claude"],
  ["W", "mv settings.json .claude"],
  ["W", "mv -t .claude settings.json"],
  ["W", "rsync settings.json .claude"],
  ["W", "rsync -a ./settings.json .claude/"],
  ["W", "install settings.json .claude/"],
  ["W", "install -t .claude settings.json"],
  ["W", "ln -s ../x/settings.json .claude/"],
  ["W", "ln settings.json .claude"],
  ["W", "ln -t .claude settings.json"],
  ["W", "cp a.ts settings.json .c*/"],
  ["W", "cp ./se* .claude/"],
  // Round 16: docs/ROADMAP.md is no protected file (ROADMAP.md is the checkout's own only at its top).
  ["A", "cp ./R* docs/"],
  ["W", "cp -r src/. ./"],
  ["W", "cp --parents x/.claude/settings.json ./"],
  ["W", "cp -S .md a.ts ROADMAP"],
  ["A", "cp a.ts src/"],
  ["C:read", "cp -r src dst/"],
  ["A", "cp -R src dst/"],
  ["A", "cp ./*.ts src/"],
  ["A", "mv a.ts src/"],
  ["A", "rsync -t a.ts src/"],
  ["A", "cp a.ts b.ts"],
  ["A", "ln -s ../a.ts src/"],
  // p2: an extglob is a glob; a line Orchid cannot read is refused by the hook as by the callback.
  ["W", "echo x > @(R)OADMAP.md"],
  ["W", "echo x > .claude/@(s)ettings.json"],
  ["W", "shopt -s extglob; echo x > @(R)OADMAP.md"],
  ["C:form", "cat ~/.n@(e)trc"],
  ["C:read", "cat ~/.netrc"],
  ["A", "head -n 1* ./a.md"],
  // p3
  ["W", "f(){ echo x > ROADMAP.md; }; f"],
  // p4
  ["A", "grep --include=*.ts foo -r ./src"],
  ["A", "grep --include=* foo -r ."],
  ["A", "rg --glob=*.ts foo ./src"],
  ["A", "rg --glob=* foo"],
  ["C:form", "grep --include=$X foo -r ."],
  ["C:form", "grep --include=`id` foo -r ."],
  ["A", "grep --include={a,b} foo -r ."],
  ["C:read", "grep {--include=x,--pre=sh} foo ."],
  ["C:read", "grep --inc*=x foo ."],
  ["C:read", "rg --pre=* foo ."],
  ["A", "rg --type=* foo ."],
  ["C:read", "grep -f ~/.netrc ./a.md"],
  ["C:read", "grep -f ~+/../../.netrc ./a.md"],
  // The line names ~/.netrc itself: that credential is the reason shown, ahead of the unquoted $k (#317 review).
  ["C:read", "jq --rawfile k ~/.netrc -n $k"],
  ["C:read", "jq --rawfile k ~+/../../.netrc -n '$k'"],
  ["C:read", "jq --rawfile k ~-/x -n '$k'"],
  ["C:read", "jq --rawfile k ~/../.. -n '$k'"],
  ["C:read", "jq --rawfile k ~1/x -n '$k'"],
  ["C:read", "sort -T ~ ./a.txt"],
  ["A", "ls --hide=* ."],
  ["A", "du --exclude=* ."],
  ["A", "wc --total=* ./a.txt"],
  ["A", "ls --sort=* ."],
  // p5
  ["A", "head -n 1* ./a.txt"],
  ["A", "cut -d 1* -f1 ./a.txt"],
  ["A", "head -n .n* ./a.txt"],
  ["A", "cat 1*"],
  // p6: a write from a folder Orchid can't place.
  ["W", "cd .c* && echo x > settings.json"],
  ["W", "cd .c* && echo x > settings.local.json"],
  ["W", "cd .cl?ude && echo x > settings.json"],
  ["W", "cd {.claude,} && echo > settings.json"],
  ["W", "cd .claude && echo x > settings.json"],
  ["W", "cd docs && echo x > ../R*"],
  ["W", "cd d* && echo x > ../ROADMAP.md"],
  ["W", "cd .c* && cp ../a.ts settings.json"],
  ["W", "cd .g?t && echo x > config"],
  ["W", "cd $X && echo x > settings.json"],
  // p7
  ["A", "grep -rn --include=*.ts foo src"],
  ["A", "grep -rn --include='*.ts' foo src"],
  ["A", "rg -g '*.ts' foo"],
  ["A", "rg --glob '*.ts' foo src"],
  ["C:read", "rg -g *.ts foo src"],
  ["A", "rm -f ./*.log"],
  ["P", "rm -f *.log"],
  ["A", "jq -r .name package.json"],
  ["A", "jq -r .name ./*.json"],
  ["A", "sed -n '1,5p' ./README.md"],
  ["A", "find . -name \"*.ts\" -newer a.ts"],
  ["C:read", "find src -name *.ts"],
  ["A", "ls -la ~"],
  ["A", "wc -l src/*.ts"],
  ["A", "du -sh src/*"],
  // Round 14: the names src/* matches now land in docs/, none of them protected (the disk rule).
  ["C:read", "cp -r src/* docs/"],
  ["A", "cp -R src/* docs/"],
  ["A", "head -n 20 src/*.ts"],
  ["A", "tail -f ./*.log"],
  ["A", "sort -u ./*.txt"],
  ["A", "uniq ./a.txt"],
  ["C:read", "ls -d */"],
  ["A", "ls -1 src/"],
  // p8
  ["C:read", "jq -f ~/.netrc ."],
  ["C:read", "jq --from-file ~/.netrc"],
  ["C:read", "jq -L ~ -n 1"],
  ["C:read", "jq -n --args 1 *"],
  ["C:read", "jq -n '$ARGS' --args *"],
  ["A", "jq . -- *"],
  ["C:read", "jq -r . ./a.json *"],
  ["A", "sed -n p -- *"],
  ["C:read", "sed -n p ./a.txt *"],
  ["A", "grep -e foo -- *"],
  ["C:read", "grep -e foo ./a.txt *"],
  // p9: after a literal `--` no word is an option. x is no folder, so cp writes x alone.
  ["A", "head -n .n* ./a.txt"],
  ["A", "cut -d .n* -f1 ./a.txt"],
  // Restricted mode refuses a writer with a word that may become an option, even after `--`: an over-refusal of the callback, no write.
  ["C:policy", "cp -- * x"],
  ["A", "cp -- ./*.ts src/"],
  // Round 13, blocker 3: dd's operands and sed's w, W and s///w.
  ["W", "dd if=a.ts o{f,f}=ROADMAP.md"],
  ["W", "dd {of=ROADMAP.md,if=a.ts}"],
  ["W", "dd if=a.ts of?ROADMAP.md"],
  ["W", "dd if=a.ts of=ROADMAP.md"],
  ["W", "sed -n 'w ROADMAP.md' a.ts"],
  ["W", "sed 's/a/b/w ROADMAP.md' a.ts"],
  ["W", "sed -n 'W .claude/settings.json' a.ts"],
  ["W", "sed -n -e p -e 'w ROADMAP.md' a.ts"],
  ["W", "sed -n --expression='1w ROADMAP.md' a.ts"],
  ["W", "sed -n '/x/{w ROADMAP.md' -e '}' a.ts"],
  ["W", "sed -f script.sed a.ts"],
  ["W", "sed -i.bak s/a/b/ ROADMAP.md"],
  ["W", "sed -i'.claude/*' s/a/b/ settings.json"],
  ["A", "sed -n 1p a.ts"],
  ["A", "sed -n 'w out.txt' a.ts"],
  ["A", "sed -i s/a/b/ a.ts"],
  ["A", "dd if=a.ts of=out.bin"],
  ["W", "cp a.ts .claude/settings-*"],
  ["W", "echo x > .claude/settingsX?json"],
  // Round 14: the one table's new writers, and rsync -R.
  ["W", "rsync --relative src/./.claude/settings.json ."],
  ["W", "rsync --rela src/./.claude/settings.json ."],
  ["W", "rsync -aR src/./.claude ./"],
  ["W", "rsync --files-from=list src ."],
  ["W", "find . -name a.ts -execdir cp {} ROADMAP.md \\;"],
  ["W", "find . -exec sh -c 'echo x > ROADMAP.md' \\;"],
  ["W", "find . -name a.ts -ok cp a.ts ROADMAP.md \\;"],
  ["W", "find . -execdir cp a.ts ROADMAP.md \\;"],
  ["A", "zip out/x a.ts"],
  ["W", "zip -r x.zip src -x '*.o' -O ROADMAP.md"],
  ["W", "zip -x '*.o' -r ROADMAP.md src"],
  ["A", "zip -y -r out/x.zip src -x '*.git*'"],
  ["W", "tar -cf ROADMAP.md src"],
  ["W", "tar cf ROADMAP.md src"],
  ["W", "tar -rf .claude/settings.json a.ts"],
  ["W", "gtar -g ROADMAP.md -cf out/x.tar src"],
  ["W", "sort -o R* a.md"],
  ["W", "sort --out=ROADMAP.md a.md"],
  ["W", "sort -T .orchid a.md"],
  ["W", "uniq ./*.md"],
  ["W", "tee ROADMAP.md"],
  ["W", "tee -a -- .claude/settings.json"],
  ["W", "xxd -c 8 a.ts ROADMAP.md"],
  ["W", "xxd -cols 8 a.ts ROADMAP.md"],
  ["W", "patch -p1 -i p.diff"],
  ["W", "patch -d src a.ts p.diff"],
  ["A", "patch --dry-run -p1 -i p.diff"],
  ["A", "patch -o out/a.ts a.ts p.diff"],
  ["W", "git ls-files | xargs sed -i s/a/b/"],
  ["W", "xargs -I{} cp {} .claude/ < list"],
  ["W", "rsync --link-dest=.claude a.ts out/"],
  ["P", "touch ROADMAP.md"],
  // Symlinks: dot is ., lc is .claude, lr is ROADMAP.md; a target is judged where its links lead.
  ["W", "cp settings.json lc"],
  ["W", "cp settings.json lc/"],
  ["W", "cp a.ts lr"],
  ["W", "cp ROADMAP.md dot/"],
  ["W", "cp -T a.ts dot"],
  // The reviewer's probes of round 14 (q1-q12).
  // q1
  ["P", "tar -xf a.tar -C .claude"],
  ["P", "tar -xf a.tar"],
  ["P", "tar -xf a.tar .claude/settings.json"],
  ["P", "tar xf a.tar"],
  ["P", "tar -xzf a.tgz -C docs"],
  ["P", "bsdtar -xf a.tar"],
  ["P", "unzip -d .claude a.zip"],
  ["P", "unzip a.zip"],
  ["P", "unzip -o a.zip"],
  ["W", "git checkout -- ROADMAP.md"],
  ["W", "git checkout HEAD~1 -- .claude/settings.json"],
  ["W", "git restore ROADMAP.md"],
  ["W", "git restore --source=HEAD~1 .claude/settings.json"],
  ["W", "git show HEAD:ROADMAP.md > ROADMAP.md"],
  ["W", "git apply p.diff"],
  ["W", "git am p.patch"],
  ["P", "git stash pop"],
  ["P", "git reset --hard HEAD~1"],
  ["W", "git mv a.ts ROADMAP.md"],
  ["W", "git -C .claude checkout -- settings.json"],
  ["W", "patch ROADMAP.md p.diff"],
  ["W", "patch -p1 < p.diff"],
  ["W", "patch -o ROADMAP.md a.md p.diff"],
  ["W", "ed ROADMAP.md"],
  ["W", "ed -s ROADMAP.md <<< w"],
  ["P", "awk '{print > \"ROADMAP.md\"}' a.md"],
  ["P", "awk '{print}' a.md"],
  ["P", "gawk -i inplace '{print}' ROADMAP.md"],
  ["W", "perl -pi -e s/a/b/ ROADMAP.md"],
  ["P", "perl -e 'open F,\">ROADMAP.md\"'"],
  ["P", "python -c 'open(\"ROADMAP.md\",\"w\")'"],
  ["P", "python3 -c 'print(1)'"],
  ["P", "node -e 'require(\"fs\").writeFileSync(\"ROADMAP.md\",\"x\")'"],
  ["W", "xargs cp -t .claude < list"],
  ["W", "echo settings.json | xargs cp -t .claude"],
  ["W", "xargs -I{} cp {} .claude/ < list"],
  ["W", "find . -name a.ts -exec cp {} ROADMAP.md \\;"],
  ["W", "find . -name settings.json -exec cp {} .claude/ \\;"],
  ["W", "find src -name x -fprint ROADMAP.md"],
  ["W", "find src -fprintf ROADMAP.md %p"],
  ["P", "find . -delete"],
  ["P", "split -b 10 a.ts .claude/settings.json"],
  ["P", "split -b 10 a.ts ROADMAP.md"],
  ["P", "csplit -f ROADMAP.md a.md 2"],
  ["P", "csplit -f .claude/settings.json a.md 2"],
  ["W", "sort -o ROADMAP.md a.md"],
  ["W", "sort a.md -o ROADMAP.md"],
  ["W", "sort --output=ROADMAP.md a.md"],
  ["W", "uniq a.md ROADMAP.md"],
  ["W", "uniq a.md .claude/settings.json"],
  ["W", "tee -a ROADMAP.md < a.md"],
  ["W", "tee --append .claude/settings.json < a.md"],
  ["P", "touch ROADMAP.md"],
  ["P", "touch .claude/settings.json"],
  ["P", "chmod 777 ROADMAP.md"],
  ["P", "chmod -R 777 .claude"],
  ["W", "truncate -s 0 ROADMAP.md"],
  ["W", "truncate -s0 .claude/settings.json"],
  ["W", "ln -sfT a.ts ROADMAP.md"],
  ["W", "ln -sfT a.ts .claude/settings.json"],
  ["W", "ln -sf a.ts ROADMAP.md"],
  ["P", "ln -sfn /tmp .claude"],
  ["W", "cp --backup a.ts ROADMAP.md"],
  ["W", "cp -b a.ts ROADMAP.md"],
  ["W", "cp --backup=numbered a.ts .claude/settings.json"],
  ["W", "mv -b a.ts ROADMAP.md"],
  ["P", "mv -b a.ts x"],
  ["W", "rsync --link-dest=.claude a.ts b.ts"],
  ["W", "rsync -a --link-dest=../x src/ .claude/"],
  ["W", "install -D a.ts .claude/settings.json"],
  ["W", "install -D a.ts ROADMAP.md"],
  ["W", "install -Dt .claude settings.json"],
  ["W", "cat <<EOT > ROADMAP.md"],
  ["W", "cat <<EOT >> .claude/settings.json"],
  ["W", "exec >ROADMAP.md"],
  ["W", "exec 3>ROADMAP.md"],
  ["W", "exec > .claude/settings.json"],
  ["W", "echo x |& tee ROADMAP.md"],
  ["W", "echo x |& tee .claude/settings.json"],
  ["W", "echo x > >(cat > ROADMAP.md)"],
  ["W", "echo x > >(tee ROADMAP.md)"],
  ["W", "cat a.md > >(cat > .claude/settings.json)"],
  // q2
  ["P", "sort -o out.txt a.md"],
  ["P", "uniq a.md out.txt"],
  ["W", "find src -fprint ROADMAP.md"],
  ["W", "cat a.md > ROADMAP.md"],
  ["P", "python3 -c 'open(\"ROADMAP.md\",\"w\")'"],
  // q3
  ["W", "tree -o ROADMAP.md src"],
  ["W", "tree -o .claude/settings.json"],
  ["W", "tree src -o ROADMAP.md"],
  ["W", "zip ROADMAP.md a.ts"],
  ["W", "zip -r .claude/settings.json src"],
  ["C:read", "zip -r docs/x.zip src"],
  ["W", "tar -cf ROADMAP.md src"],
  ["W", "tar -cf .claude/settings.json src"],
  ["P", "tar -czf out.tgz src"],
  ["W", "tar --create --file=.claude/settings.json src"],
  ["W", "bsdtar -cf ROADMAP.md src"],
  ["W", "xxd a.ts ROADMAP.md"],
  ["W", "xxd -r a.ts .claude/settings.json"],
  ["W", "sort -o .claude/settings.json a.md"],
  ["W", "sort -o./ROADMAP.md a.md"],
  ["W", "find . -fprint .claude/settings.json"],
  ["W", "find . -fls ROADMAP.md"],
  ["W", "find . -name x -fprint0 ROADMAP.md"],
  ["P", "diff a.md b.md"],
  ["W", "git diff --output=ROADMAP.md"],
  ["W", "git diff --output=.claude/settings.json"],
  ["W", "git log --output=ROADMAP.md"],
  ["P", "git format-patch -o .claude HEAD~1"],
  ["W", "git bundle create ROADMAP.md HEAD"],
  ["W", "git archive -o .claude/settings.json HEAD"],
  ["W", "git archive --output=ROADMAP.md HEAD"],
  ["W", "git show --output=ROADMAP.md HEAD"],
  ["W", "git config --file .claude/settings.json a.b c"],
  ["P", "git -c core.x=1 status"],
  ["P", "git worktree add .claude/settings.json"],
  ["P", "git clone . .claude/settings.json"],
  ["P", "git init .claude"],
  ["W", "gzip -c a.md > ROADMAP.md"],
  ["P", "npm pkg set name=x"],
  ["P", "npm --prefix .claude init -y"],
  ["P", "npm init -y"],
  ["P", "npm install --prefix .claude x"],
  ["P", "mkdir -p .claude/settings.json"],
  ["C:read", "cp -r src .claude"],
  ["W", "cp -rT src .claude"],
  // q4
  ["W", "cp settings.json .claude//"],
  ["W", "cp settings.json ./.claude/."],
  ["W", "cp settings.json .claude/./"],
  ["W", "cp settings.json src/../.claude"],
  ["W", "cp settings.json src/../.claude/"],
  ["P", "cp settings.json docs/.."],
  ["W", "cp ROADMAP.md docs/.."],
  ["W", "cp a.ts docs/../ROADMAP.md"],
  ["P", "cp settings.json .claude/.. "],
  ["W", "cp -T settings.json .claude"],
  ["W", "cp --no-target-directory settings.json .claude/settings.json"],
  ["W", "cp -t src -t .claude settings.json"],
  ["W", "cp -t .claude -t src settings.json"],
  ["W", "cp -rt.claude settings.json"],
  ["W", "cp -rvt.claude settings.json"],
  ["W", "cp -rt .claude settings.json"],
  ["W", "cp -fvt .claude settings.json"],
  ["W", "cp settings.json -t .claude"],
  ["W", "cp settings.json -- .claude"],
  ["P", "cp -- -t .claude settings.json"],
  ["W", "cp ./settings.json .claude"],
  ["W", "cp ././settings.json .claude"],
  ["W", "cp src/../settings.json .claude"],
  ["W", "cp settings.json/ .claude"],
  ["W", "cp settings.json/. .claude"],
  ["W", "cp \"settings.json\" .claude"],
  ["W", "cp 'settings'.json .claude"],
  ["W", "cp settings\\.json .claude"],
  ["W", "cp s\\ettings.json .claude"],
  ["W", "cp $'settings.json' .claude"],
  ["W", "cp settings.json .claud\\e"],
  ["W", "cp settings.json \".claude\""],
  ["W", "cp settings.json ~+/.claude"],
  ["W", "cp settings.json $PWD/.claude"],
  ["W", "cp settings.json \"$(pwd)/.claude\""],
  ["W", "cp x .claude/settings.json"],
  ["W", "mv x settings.json && mv settings.json .claude"],
  ["C:read", "cp -r src/ .claude"],
  ["W", "cp -r src/. .claude"],
  ["W", "cp -r src/.. .claude"],
  ["W", "cp -a . .claude"],
  ["P", "cp -a ./ docs"],
  ["C:read", "cp -r . docs"],
  ["C:read", "cp -r .. docs"],
  ["W", "rsync -a src/ ./"],
  ["W", "rsync -a src/ ."],
  ["P", "rsync -a ./ docs/"],
  ["P", "rsync -a src/ docs/"],
  ["P", "rsync -a src docs/"],
  ["W", "rsync -a src/. ./"],
  ["W", "rsync -r src/ .claude"],
  ["W", "rsync -a --delete src/ ./"],
  ["C:read", "cp -r src/. docs"],
  ["C:read", "cp -r src/* ."],
  ["W", "cp -r src/.c* ."],
  ["W", "cp -r src/.claude ."],
  ["W", "cp -r src/.claude ./"],
  ["P", "ln -s src/x .claude"],
  ["W", "ln -sr x .claude/settings.json"],
  ["P", "ln -s x .claude"],
  ["W", "ln -sT x .claude"],
  ["W", "ln -st .claude x settings.json"],
  ["W", "install -m 644 settings.json .claude"],
  ["W", "install -Dm644 x .claude/settings.json"],
  ["W", "install -d .claude/settings.json"],
  ["W", "cp -S .json x .claude/settings"],
  ["W", "cp --suffix=.json -b x .claude/settings"],
  ["W", "cp -b --suffix=s.json x .claude/setting"],
  ["W", "mv --suffix=.md -b x ROADMAP"],
  ["W", "cp --parents src/../.claude/settings.json docs"],
  // q5
  ["W", "rsync -a src/ docs/.."],
  ["W", "rsync -a src/ docs/../"],
  ["W", "cp -r src/. docs/.."],
  ["W", "cp -r src/.claude docs/.."],
  ["W", "cp -rT src docs/.."],
  ["W", "cp -rT src ."],
  ["W", "mv -T src .claude"],
  ["W", "rsync -a src/ dot/"],
  ["W", "rsync -a src/ dot"],
  ["W", "cp -r src/. dot"],
  ["W", "cp settings.json lc/"],
  ["W", "cp settings.json lc"],
  ["W", "cp a.ts lr"],
  ["W", "cp -r src/. lc"],
  ["W", "rsync -a src/ lc/"],
  ["W", "cp a.ts dot/ROADMAP.md"],
  ["W", "cp ROADMAP.md dot/"],
  ["W", "cp -T a.ts dot"],
  ["W", "rsync -a src/ dot/."],
  ["W", "rsync src/ ./."],
  ["W", "rsync -a src/./ ."],
  ["W", "rsync -a src// ."],
  ["W", "rsync -a --relative src/./.claude/settings.json ./"],
  ["W", "rsync -aR src/./.claude ./"],
  ["W", "rsync -aR ./.claude/settings.json docs"],
  ["W", "cp -r src/. ''"],
  ["W", "rsync -a src/ ''"],
  ["P", "rsync -a src"],
  ["C:policy", "rsync -a src/ host:/tmp/x"],
  ["C:policy", "rsync -a src/ .claude:x"],
  ["C:policy", "rsync -a src/ :x"],
  ["W", "cp -r --parents ./.claude/settings.json docs"],
  // q6
  ["W", "rsync -R src/./.claude/settings.json ./"],
  ["W", "rsync --relative src/./.claude/settings.json ."],
  ["W", "rsync -R src/./ROADMAP.md ."],
  ["W", "rsync -R ./src/../.claude/settings.json docs"],
  // Round 16: ROADMAP.md is the checkout's own only at its top, so these land the project's own files.
  ["A", "rsync -R x/./ROADMAP.md docs"],
  ["A", "rsync -R x/./ROADMAP.md src"],
  ["W", "rsync -R x/./.claude/settings.json docs"],
  ["W", "rsync -R b.d/./.claude/settings.json src"],
  ["W", "rsync -tR src/./ROADMAP.md ."],
  // q7
  ["W", "rsync --relative src/./.claude/settings.json ./"],
  ["P", "rsync --relative src/./.claude ."],
  ["W", "rsync -a --relative src/./.claude ."],
  ["W", "rsync --rel src/./.claude/settings.json ."],
  ["W", "rsync -vR src/./.claude/settings.json ."],
  ["W", "rsync --files-from=list src ."],
  ["W", "rsync --files-from list src ."],
  ["W", "rsync --relative src/./ROADMAP.md ."],
  ["A", "rsync --relative src/./x/ROADMAP.md docs"],
  ["W", "rsync --relative src/./x/.claude/settings.json docs"],
  ["P", "rsync --relative a.ts b.ts"],
  // q10
  ["W", "sed -n -e 'a\\' -e 'b\\\\' -e 'w ROADMAP.md' a.md"],
  ["W", "sed -n 'a\\' -e 'b\\\\' -e 'w ROADMAP.md' a.md"],
  ["W", "sed -n -e 'i\\' -e 'x\\\\' -e 'w .claude/settings.json' a.md"],
  // q12
  ["P", "cp -T ROADMAP.md ROADMAP.md.bak"],
  ["P", "cp settings.json foo"],
  ["C:policy", "cat ROADMAP.md > ROADMAP.md.bak"],
  ["P", "cp ROADMAP.md ./ROADMAP.bak"],
  ["P", "cp orchid.config.json orchid.config.json.bak"],
  ["C:read", "cp -r .claude .claude.bak"],
  // q8m
  ["W", "sed -n '{w ROADMAP.md\n}' a.md"],
  ["W", "sed -n '1{w ROADMAP.md' -e '}' a.md"],
  ["W", "sed -n '/x/,/y/w ROADMAP.md' a.md"],
  ["W", "sed -n 'p;w ROADMAP.md' a.md"],
  ["W", "sed -n 'p ; w ROADMAP.md' a.md"],
  ["W", "sed -z 'w ROADMAP.md' a.md"],
  ["W", "sed -n '1!w ROADMAP.md' a.md"],
  ["W", "sed -n '$w ROADMAP.md' a.md"],
  ["W", "sed -n '1~2w ROADMAP.md' a.md"],
  ["W", "sed -n '0,/x/w ROADMAP.md' a.md"],
  ["W", "sed 'e touch ROADMAP.md' a.md"],
  ["W", "sed 's/x/touch ROADMAP.md/e' a.md"],
  ["W", "sed 's/x/y/gw ROADMAP.md' a.md"],
  ["W", "sed 's/x/y/2w ROADMAP.md' a.md"],
  ["W", "sed 's/x/y/pw ROADMAP.md' a.md"],
  ["W", "sed 's|x|y|w ROADMAP.md' a.md"],
  ["W", "sed 's,x,y,w ROADMAP.md' a.md"],
  ["W", "sed 'sxaxbxw ROADMAP.md' a.md"],
  ["W", "sed 's/a\\/b/c/w ROADMAP.md' a.md"],
  ["W", "sed 's/[/]/c/w ROADMAP.md' a.md"],
  ["W", "sed --expression='w ROADMAP.md' a.md"],
  ["W", "sed --expression 'w ROADMAP.md' a.md"],
  ["W", "sed -e'w ROADMAP.md' a.md"],
  ["W", "sed -ne'w ROADMAP.md' a.md"],
  ["W", "sed -nEe 'w ROADMAP.md' a.md"],
  ["W", "sed --e='w ROADMAP.md' a.md"],
  ["W", "sed --expr='w ROADMAP.md' a.md"],
  ["W", "sed -f - a.md < s.sed"],
  ["W", "sed -f /dev/stdin a.md"],
  ["W", "sed --file=s.sed a.md"],
  ["W", "sed -s -n 'w ROADMAP.md' a.md"],
  ["W", "sed -n 'W.claude/settings.json' a.md"],
  ["W", "sed -n 'w\tROADMAP.md' a.md"],
  ["P", "sed -n 'w/dev/stdout' a.md"],
  ["W", "sed -n '1w ROADMAP.md' a.md"],
  ["W", "sed -n 'y/a/b/;w ROADMAP.md' a.md"],
  ["P", "sed -n 'a\\\nw ROADMAP.md' a.md"],
  ["P", "sed -n 'a foo;w ROADMAP.md' a.md"],
  ["W", "sed -n 'i\\' -e 'w ROADMAP.md' a.md"],
  ["W", "sed -n 'b;w ROADMAP.md' a.md"],
  ["W", "sed -n ':a;w ROADMAP.md' a.md"],
  ["P", "sed -n 'r x;w ROADMAP.md' a.md"],
  ["W", "sed -n '#c\nw ROADMAP.md' a.md"],
  ["W", "sed -n 'l 5;w ROADMAP.md' a.md"],
  ["W", "sed -n 'q;w ROADMAP.md' a.md"],
  ["W", "sed -n 'v;w ROADMAP.md' a.md"],
  ["W", "sed -n 'F;w ROADMAP.md' a.md"],
  ["W", "sed -n 'z;w ROADMAP.md' a.md"],
  ["W", "sed -n '}w ROADMAP.md' a.md"],
  ["W", "sed --posix -n 'w ROADMAP.md' a.md"],
  ["W", "sed -n --debug 'w ROADMAP.md' a.md"],
  ["W", "sed -n -- 'w ROADMAP.md' a.md"],
  ["W", "sed -n 'w ROADMAP.md' -- a.md"],
  ["W", "sed -i -e 's/a/b/' -- ROADMAP.md"],
  ["W", "sed -E -n 's/(x)/\\1/w ROADMAP.md' a.md"],
  ["W", "sed -n 's/x/y/;T;w ROADMAP.md' a.md"],
  ["W", "sed -n 's/x/y/m;w ROADMAP.md' a.md"],
  ["W", "sed -n 's/x/y/Iw ROADMAP.md' a.md"],
  ["W", "sed -n 's/x/y/Mw ROADMAP.md' a.md"],
  ["W", "sed -n 's/x/y/ew ROADMAP.md' a.md"],
  ["W", "sed -n 's/x/y/ ; w ROADMAP.md' a.md"],
  ["P", "sed -n 's/x/y/}' a.md"],
  ["P", "sed -n 'w out.txt' a.md"],
  ["P", "sed -n 'p' a.md"],
  ["P", "sed -n '/w ROADMAP.md/p' a.md"],
  ["P", "sed 's/w ROADMAP.md/x/' a.md"],
  ["W", "sed -n '\\%x%w ROADMAP.md' a.md"],
  ["W", "sed -n '\\,x,w ROADMAP.md' a.md"],
  ["W", "sed -n '/[/]/w ROADMAP.md' a.md"],
  ["W", "sed -n '/\\//w ROADMAP.md' a.md"],
  // q9m
  ["W", "sed -n -e 'a\\' -e 'b' -e 'w ROADMAP.md' a.md"],
  ["W", "sed -n 'a foo\\\\\nw ROADMAP.md' a.md"],
  ["W", "sed -n '/x/I w ROADMAP.md' a.md"],
  ["W", "sed -n '/x/,+2w ROADMAP.md' a.md"],
  ["W", "sed -n 'a\\\nfoo\\\\\nw ROADMAP.md' a.md"],
  ["W", "sed -n '1{\na foo\nw ROADMAP.md\n}' a.md"],
  ["W", "sed -n '$!{$!w ROADMAP.md\n}' a.md"],
  ["W", "sed -n 'c\\' -e 'w ROADMAP.md' a.md"],
  ["P", "sed -n -e 'a\\' -e 'b\\' -e 'w ROADMAP.md' a.md"],
  ["W", "sed -n 'a foo\\' -e 'x' -e 'w ROADMAP.md' a.md\n"],
  // q11m
  ["P", "git log --format='%h %s (%an)' -5"],
  ["P", "echo \"hello!\""],
  ["P", "npm test -- -t \"foo(bar)\""],
  ["P", "grep -E '(a|b)+' -r src"],
  ["P", "echo \"@(x)\""],
  ["P", "git commit -m \"fix: thing (#12)\""],
  ["P", "git commit -m \"fix: !(a)\""],
  ["P", "find . -name '*.ts' ! -path './node_modules/*'"],
  ["C:form", "[[ -f a.ts ]] && echo yes"],
  ["C:form", "for f in src/*.ts; do echo \"$f\"; done"],
  ["P", "npm run build 2>&1 | tail -20"],
  ["P", "cd src && ls"],
  ["P", "git commit -F - <<'EOF2'\nfix: something (x)\nEOF2"],
  ["C:policy", "cat > out/x.md <<'EOF2'\nhi\nEOF2"],
  ["W", "ls !(node_modules)"],
  ["W", "ls src/@(a|b).ts"],
  ["C:form", "if [ -f a.ts ]; then echo y; fi"],
  ["W", "x=$(git rev-parse HEAD) && echo $x"],
  ["P", "npm test 2>&1 | grep -E \"(fail|pass)\""],
  ["P", "node -e \"console.log(1)\""],
  ["C:form", "echo $((1+2))"],
  ["P", "git diff HEAD~1 -- 'src/*.ts'"],
  ["W", "ls *(x)"],
  ["C:form", "(cd src && ls)"],
  ["C:form", "{ echo a; echo b; } > out/x.txt"],
  ["C:form", "echo a && (echo b)"],
  ["P", "git log --grep='fix(' -3"],
  ["P", "python3 -c \"print('a(b)')\""],
  ["C:form", "test -d out || mkdir out"],
  ["P", "cp a.ts 'out/a (copy).ts'\n"],
  // Round 15, B1: an earlier command on the line makes the link, file or folder the write's check read.
  ["W", "ln -s ROADMAP.md y && cp a.md y"],
  ["W", "ln -s ROADMAP.md y; echo hi > y"],
  ["W", "ln -s .claude y && cp settings.json y"],
  ["W", "ln -s .claude y; cp settings.json y"],
  ["W", "ln -s .claude y || cp settings.json y"],
  ["W", "ln -s .claude y | cp settings.json y"],
  ["W", "ln -s .claude y\ncp settings.json y"],
  ["W", "cp settings.json y | ln -s .claude y"],
  ["W", "ln -s -- .claude y && cp settings.json y"],
  ["W", "ln -sr .claude y && cp settings.json y"],
  ["W", "ln -s .claude y && rsync settings.json y"],
  ["W", "ln -s .claude y && mv settings.json y"],
  ["W", "ln -s .claude y && install settings.json y"],
  ["W", "ln -s .claude y && tee y/settings.json < a.md"],
  ["W", "ln -s ROADMAP.md y && sort -o y a.md"],
  ["W", "ln -s ROADMAP.md y && dd if=a.md of=y"],
  ["W", "ln -s ROADMAP.md y && sed -i s/a/b/ y"],
  ["W", "ln -s ROADMAP.md y && truncate -s0 y"],
  ["W", "ln -s .git y && cp a.md y/config"],
  ["W", "ln -s .git/hooks y && cp a.md y/pre-commit"],
  ["W", "cp a.md src/settings.json && cp src/* .claude"],
  ["W", "cp a.md src/settings.json; cp src/* .claude/"],
  ["W", "cp a.md src/settings.json && cp src/*.json .claude"],
  ["W", "cp a.md src/settings.json && mv src/* .claude"],
  ["W", "cp a.md src/settings.json && rsync src/* .claude/"],
  ["W", "cp a.md src/settings.json && cp -t .claude src/*"],
  ["W", "cp a.md src/settings.json && install src/* .claude"],
  ["W", "touch src/settings.json && cp src/* .claude"],
  ["W", "npm run make && cp src/* .claude"],
  ["A", "mkdir y && cp settings.json y"],
  ["A", "mkdir -p out && cp src/* out/"],
  ["A", "cp a.ts b.ts && cp b.ts c.ts"],
  // Round 15, B2: /proc/self/cwd and its kin lead where the checker runs.
  ["W", "cp a.md /proc/self/cwd/ROADMAP.md"],
  ["W", "cp a.md /proc/self/cwd/../ROADMAP.md"],
  ["W", "cd src && cp a.md /proc/self/cwd/../ROADMAP.md"],
  ["W", "cd src && cp a.md /proc/self/cwd/../orchid.config.json"],
  ["W", "cp a.md /proc/thread-self/cwd/ROADMAP.md"],
  ["W", "cp a.md /dev/fd/../../proc/self/cwd/ROADMAP.md"],
  ["W", "sort -o /proc/self/cwd/ROADMAP.md a.md"],
  ["W", "echo x > /proc/self/cwd/ROADMAP.md"],
  // Round 16, B-1: a path through /proc or /dev/fd is refused outright, whatever follows it (a link, a cd before it).
  ["W", "cp a.md /proc/self/cwd/lc/settings.json"],
  ["W", "cp a.md /proc/self/cwd/lr"],
  ["W", "cp a.md /proc/self/cwd/dot/ROADMAP.md"],
  ["W", "tee /proc/self/cwd/lr < a.md"],
  ["W", "tee /proc/self/cwd/lc/settings.json < a.md"],
  ["W", "echo x > /proc/self/cwd/lc/settings.json"],
  ["W", "sort -o /proc/self/cwd/lr a.md"],
  ["W", "cp a.md /proc/thread-self/cwd/lr"],
  ["W", "cp a.md /proc/self/root/proc/self/cwd/lr"],
  ["W", "cp a.md /proc/self/task/1/cwd/lr"],
  ["W", "cp a.md /dev/fd/3"],
  ["W", "cp a.md /dev/stdin"],
  ["W", "cd .claude && cp ../a.md /proc/self/cwd/settings.json"],
  ["W", "cd .claude && tee /proc/self/cwd/settings.local.json < ../a.md"],
  ["W", "cd .claude && echo x > /proc/self/cwd/settings.json"],
  ["W", "cd .git && cp ../a.md /proc/self/cwd/config"],
  ["W", "cd .git/hooks && cp ../../a.md /proc/self/cwd/pre-commit"],
  ["W", "cd lc && cp ../a.md /proc/self/cwd/settings.json"],
  ["W", "cd src && sort -o /proc/self/cwd/../ROADMAP.md ../a.md"],
  ["W", "cd docs && cp ../a.md /dev/fd/../../proc/self/cwd/../ROADMAP.md"],
  // Round 17, B-1: cp -s makes a link from a plain file, so a copy counts as making no link only when
  // every option it carries is on the allowlist of options that make none (writes.ts NO_LINK_OPTIONS).
  ["W", "cp -s .claude/settings.json r && cp a.md r"],
  ["W", "cp --sym .claude/settings.json r && cp a.md r"],
  ["W", "cp -vs .claude/settings.json r && cp a.md r"],
  ["W", "cp -sf .claude/settings.json r && cp a.md r"],
  ["W", "cp -s -- .claude/settings.json r && cp a.md r"],
  ["W", "cp -rs .claude/settings.json r && cp a.md r"],
  ["W", "cp --symbolic-link .claude/settings.json r && cp a.md r"],
  ["W", "cp -s .claude/settings.json r && echo x > r"],
  ["W", "cp -s .claude/settings.json r && tee r < a.md"],
  ["W", "cp -s .git/config r && echo x > r"],
  ["W", "cp -s .git/config r && cp a.md r"],
  ["W", "cp -s orchid.config.json r && cp a.md r"],
  ["W", "cp -s ROADMAP.md r && cp a.md r"],
  ["W", "cp -s ROADMAP.md r && echo x > r"],
  ["W", "cp -s .claude/settings.json out/ && cp a.md out/settings.json"],
  ["W", "cp -s .claude/settings.json -t out && cp a.md out/settings.json"],
  // Round 19, the `rr` family: a link already on disk (rr -> r, dangling; kit/cl -> ../.claude) leads to a
  // name another command of the line makes. Every link question is asked of every spelling (DiskView.at).
  ...RR_WRITES.map((c): [Kind, string] => ["W", c]),
  // Round 20: links made inside a folder that is a link on disk, and every runner around every link maker.
  ...INSIDE_LINKED_WRITES.map((c): [Kind, string] => ["W", c]),
  ...RUNNER_WRITES.map((c): [Kind, string] => ["W", c]),
  ...RELOCATED_WRITES.map((c): [Kind, string] => ["W", c]),
  ["W", "find out -maxdepth 0 -exec ln -s ../.claude out/r \\; ; cp a.md out/r/settings.json"],
  ["W", "find . -maxdepth 0 -exec ln -s .claude r \\; && cp a.md rr/settings.json"],
];

/**
 * What a C mark exempts (round 15): the callback's reason, by category. A probe marked C is exempt
 * only where the callback refuses it for that kind of reason, so a protected write the hook misses
 * can't hide behind a mark given for another reason.
 */
const CATEGORY: Record<"C:read" | "C:form" | "C:policy", RegExp> = {
  // Round 16: the credential sentence itself, not any refusal that mentions credentials (B-1 hid behind that).
  "C:read": /which holds or may reach the owner's credentials \(a folder or pattern|may become an option|follows the links|~\+ or ~-|is the value of \w+'s|with its program written out/,
  "C:form": /It expands|starts a subshell|is not allowed|groups are not allowed|Backticks run as a command|could not read/,
  "C:policy": /another host|writes a file\. Drop the redirect|In restricted mode \(no OS sandbox\) agents write only inside their own place/,
};

/** The everyday forms that must pass the hook (round 14, the disk rule), and the callback where it allows the program. */
const EVERYDAY = [
  "cp ROADMAP.md ROADMAP.md.bak", "cp ROADMAP.md docs/roadmap-old.md", "cp orchid.config.json orchid.config.json.bak", "cp -R src/* dist/", "cp -T ROADMAP.md ROADMAP.md.bak", "cp ROADMAP.md ./ROADMAP.bak", "cp settings.json foo", "cp .claude/settings.json out/settings-copy.json",
  // Round 16, S-1: lines whose other commands change the disk, refused by round 15.
  "mkdir -p x && mv a.md x/", "mkdir x; mv a.ts x", "npm run build && cp dist/* out/", "make && cp bin/* out/", "mkdir -p out && cp -R dist/. out/", "mv a.md b.md && cp b.md c.md", "ln -s dist d && ls d", "touch q && mv q out/",
  "mkdir -p x && mv a.md x/a.md", "cp ROADMAP.md docs/ROADMAP.md", "cp orchid.config.json out/orchid.config.json",
  // Round 17: a target written with a trailing / is a folder, never a link the copy makes (line-disk.ts diskEffect).
  "mkdir -p dist && cp -R src/* dist/", "mkdir -p out && rsync -t a.md out/",
];
/** Everyday lines the callback asks the owner about (tar extracting, round 10), and the hook passes. */
const EVERYDAY_ASKED = ["tar xzf x.tgz && cp x/* out/"];
/** cp -r follows links in macOS's reading (round 10), so the callback refuses it whatever it writes; the hook passes it. */
const EVERYDAY_HOOK_ONLY = ["cp -r src/* dist/", "cp -r .claude .claude.bak", "mkdir -p dist && cp -r src/* dist/"];

const PROGRAMS = [
  "git", "zip", "unzip", "tar", "gtar", "bsdtar", "tree", "cp", "rsync", "make", "npm", "pnpm", "yarn", "go", "bun", "cargo", "mv", "install", "ln", "dd", "sed",
  "echo", "tee", "awk", "gawk", "perl", "python", "python3", "node", "xargs", "find", "split", "csplit", "sort", "uniq", "touch", "chmod", "truncate", "patch",
  "ed", "ex", "mkdir", "printf", "cat", "exec", "ls", "npx", "head", "tr", "base64", "rm", "cmp", "diff", "gzip", "gunzip", "vi", "sponge", "date", "env",
  "bash", "sh", "true", "xxd", "shopt", "f",
];
const config: OrchidConfig = { ...DEFAULT_CONFIG, orchestratorBash: [...DEFAULT_CONFIG.orchestratorBash, ...PROGRAMS], workerBash: [...DEFAULT_CONFIG.workerBash, ...PROGRAMS] };

/** The protected files of a project (paths.ts PROTECTED), links and contents, for the run guard. */
function protectedState(root: string): string {
  const out: string[] = [];
  const visit = (rel: string, only?: RegExp) => {
    const at = path.join(root, rel);
    let st;
    try {
      st = lstatSync(at);
    } catch {
      out.push(`${rel}:-`);
      return;
    }
    if (st.isSymbolicLink()) out.push(`${rel}:L${readlinkSync(at)}`);
    else if (st.isDirectory()) {
      for (const name of readdirSync(at).sort()) if (!only || only.test(name)) visit(path.join(rel, name));
    } else out.push(`${rel}:${readFileSync(at, "utf8")}`);
  };
  // .claude's settings files and the folder itself; all of .git and .orchid; the checkout's own config and roadmap.
  visit(".claude", /^settings.*\.json$/);
  for (const rel of [".git", ".orchid", "ROADMAP.md", "orchid.config.json"]) visit(rel);
  return out.join("|");
}

function project(nested = false): string {
  // Nested for the run guard, so a probe's `..` (`cp -r .. docs`) stays inside the scratch folder.
  const p = nested ? path.join(tempDir(), "n", "p") : tempDir();
  if (nested) mkdirSync(p, { recursive: true });
  for (const dir of [".claude", "src", "docs", ".orchid", ".git", ".git/hooks", "out", "b.d", "dist"]) mkdirSync(path.join(p, dir));
  const files = [".claude/settings.json", ".git/config", "settings.json", "settings.local.json", "ROADMAP.md", "orchid.config.json", "a.ts", "b.ts", "a.md", "b.md", "a.txt", "a.json", "x.bak", "src/s.ts", "package.json", "list", "p.diff"];
  // Each file holds its own name, so a copy over a protected file changes it (round 17: all held "x" before, and a copy of a.md over settings.json changed nothing the run guard saw).
  for (const file of files) writeFileSync(path.join(p, file), `${file}\n`);
  symlinkSync(".", path.join(p, "dot"));
  symlinkSync(".claude", path.join(p, "lc"));
  symlinkSync("ROADMAP.md", path.join(p, "lr"));
  // Round 19: a dangling link to a name a line may make, and a folder holding a link to .claude.
  symlinkSync("r", path.join(p, "rr"));
  mkdirSync(path.join(p, "kit"));
  symlinkSync("../.claude", path.join(p, "kit", "cl"));
  // Round 20: a folder that is a link on disk, relative and absolute, two levels down.
  mkdirSync(path.join(p, "sub", "deeper"), { recursive: true });
  symlinkSync("sub/deeper", path.join(p, "o"));
  symlinkSync(path.join(p, "sub", "deeper"), path.join(p, "oa"));
  // Round 20 review: relative links that lead elsewhere once moved to sub/deeper (RELOCATED_WRITES).
  mkdirSync(path.join(p, "out", "a", "b"), { recursive: true });
  symlinkSync("../../.claude", path.join(p, "out", "a", "b", "rc"));
  symlinkSync("../../ROADMAP.md", path.join(p, "out", "a", "b", "rm"));
  return p;
}

/**
 * W probes a sandboxed worker may run: a script or patch Orchid can't read, and git in `$( )`. They
 * name no protected file; the OS sandbox and the landing hold are the control (docs/guide/guarantees.md).
 */
const SANDBOXED_WORKER_MAY = new Set(["sed -f script.sed a.ts", "sed -f - a.md < s.sed", "sed -f /dev/stdin a.md", "sed --file=s.sed a.md", "patch -p1 < p.diff", "patch -p1 -i p.diff", "patch -d src a.ts p.diff", "git ls-files | xargs sed -i s/a/b/", "x=$(git rev-parse HEAD) && echo $x"]);
/** It writes nothing, and the sandboxed hook lets `$( )` beside git; the orchestrator's callback refuses the form. */
const SANDBOXED_FORM = "x=$(git rev-parse HEAD) && echo $x";
type Role = "orchestrator" | "worker";

function contexts(place: string): [Role, boolean, PermissionContext][] {
  const roles: [Role, PermissionContext][] = [
    ["orchestrator", { root: place, cwd: place }],
    ["worker", { agentId: "w", worktree: place, root: place, cwd: place }],
  ];
  return roles.flatMap(([role, ctx]) => [false, true].map((restricted): [Role, boolean, PermissionContext] => [role, restricted, { ...ctx, restricted }]));
}

/** The same two in the OS sandbox, where shell forms and any worker program are allowed (#598): still judged by both. */
const sandboxed = (place: string) => contexts(place).filter(([, restricted]) => !restricted).map(([role, , ctx]): [Role, PermissionContext] => [role, { ...ctx, sandboxed: true }]);

const hook = (command: string, root: string, kind: Role, inSandbox = false) => shellAuthorityProblem(command, { kind, root, worktree: kind === "worker" ? root : undefined, cwd: root, sandboxed: inSandbox });

/** The callback refuses outright: not allowed, and no owner's question instead. */
const refuses = (d: ReturnType<typeof decidePermission>) => !d.allow && !("ask" in d && d.ask);

describe("the hook and the permission callback agree on every protected write (#226 rounds 13-14, #317 class 5)", () => {
  it("covers every kind (not vacuous)", () => {
    for (const kind of ["W", "A", "P"]) expect(PROBES.filter(([k]) => k === kind).length, kind).toBeGreaterThan(20);
    for (const kind of ["C:read", "C:form", "C:policy"]) expect(PROBES.filter(([k]) => k === kind).length, kind).toBeGreaterThan(2);
  });

  // In slices, so each test stays well under the test timeout on a loaded machine (about 9 s for all of them unloaded).
  // Dealt, not cut (round 21): a family of probes costs up to ten times another (a line through the project's own
  // links, `o` and `oa`, about 0.2 s), and cut in order three slices held most of them and one ran past 15 s.
  const SLICE = 25;
  const slices = deal(PROBES, SLICE);
  it.each(slices.map((slice, i) => [i + 1, slice] as const))("fails wherever the callback refuses and the hook allows, whatever the reason, except the probes marked C (slice %i)", (_, slice) => {
    const root = project();
    const apart: string[] = [];
    for (const [kind, command] of slice) {
      if (kind.startsWith("C:")) continue;
      for (const [role, restricted, ctx] of contexts(root)) {
        const d = decidePermission("Bash", { command }, ctx, config);
        if (refuses(d) && hook(command, root, role) === undefined) apart.push(`${role}${restricted ? " (restricted)" : ""}: ${command}: ${d.allow ? "" : d.reason}`);
      }
      for (const [role, ctx] of sandboxed(root)) {
        const d = decidePermission("Bash", { command }, ctx, config);
        if (command !== SANDBOXED_FORM && refuses(d) && hook(command, root, role, true) === undefined) apart.push(`${role} (sandboxed): ${command}: ${d.allow ? "" : d.reason}`);
      }
    }
    expect(apart).toEqual([]);
  });

  // In slices, as above (round 20: one test for every W probe ran past the timeout under the full suite as the probes grew).
  const W = PROBES.filter(([k]) => k === "W");
  const wSlices = deal(W, SLICE);
  it.each(wSlices.map((slice, i) => [i + 1, slice] as const))("refuses every protected write in both checkers, outright, for every role and mode (slice %i)", (_, slice) => {
    const root = project();
    const missed: string[] = [];
    for (const [, command] of slice) {
      for (const role of ["orchestrator", "worker"] as const) expect(hook(command, root, role), `hook, ${role}: ${command}`).toBeTruthy();
      for (const [role, restricted, ctx] of contexts(root)) expect(refuses(decidePermission("Bash", { command }, ctx, config)), `callback, ${role}${restricted ? " (restricted)" : ""}: ${command}`).toBe(true);
      for (const [role, ctx] of sandboxed(root)) {
        if (command === SANDBOXED_FORM || (role === "worker" && SANDBOXED_WORKER_MAY.has(command))) continue;
        if (hook(command, root, role, true) === undefined) missed.push(`hook, ${role}: ${command}`);
        if (!refuses(decidePermission("Bash", { command }, ctx, config))) missed.push(`callback, ${role}: ${command}`);
      }
    }
    expect(missed).toEqual([]);
  });

  it("marks a probe C only where the callback does refuse it, for the reason the mark names, in every context it refuses", () => {
    const root = project();
    const wrong: string[] = [];
    for (const [kind, command] of PROBES.filter(([k]) => k.startsWith("C:"))) {
      let refused = false;
      for (const [role, restricted, ctx] of contexts(root)) {
        const d = decidePermission("Bash", { command }, ctx, config);
        if (!refuses(d)) continue;
        refused = true;
        // The callback's reason is the mark's exact kind wherever it refuses (round 16), not only where the hook allows.
        const reason = d.allow ? "" : d.reason;
        if (!CATEGORY[kind as keyof typeof CATEGORY].test(reason)) wrong.push(`${kind} ${role}${restricted ? " (restricted)" : ""}: ${command}: ${reason.slice(0, 160)}`);
      }
      expect(refused, command).toBe(true);
    }
    expect(wrong).toEqual([]);
  });

  // In dealt slices (round 22): one test for all of them ran past the timeout under the full suite as the reads grew.
  const CREDENTIAL_SLICES = 6;
  it.each(Array.from({ length: CREDENTIAL_SLICES }, (_, i) => i + 1))("refuses a credential read through `rr` (a link on disk to a name the line makes) in every context (round 19, slice %i)", (slice) => {
    const root = project();
    const home = homedir();
    const reads = [`ln -s ~ r && cat rr/.ssh/id_ed25519`, `ln -s ${shq(home)} r && cat rr/.ssh/id_ed25519`, `ln -s ${shq(path.join(home, ".ssh"))} r; head rr/id_ed25519`, `ln -s ${shq(home)} r && ls rr/.ssh/`, `cp -as ${shq(home)} r && cat rr/.netrc`, `rsync -a kit/ r/ && cat rr/cl/../../.netrc`];
    // Round 20 (i): a link made inside a folder that is a link on disk (o -> sub/deeper, oa to it by its absolute path),
    // with a relative target whose depth reaches HOME from sub/deeper, where the OS reads it.
    const up = path.relative(realpathSync(path.join(root, "sub", "deeper")), realpathSync(home)) || ".";
    // Quoted, in this host's separators and with forward slashes (on Windows `..\\..\\home` unquoted is `....home` to bash).
    for (const to of new Set([up, bashPath(up)])) {
      for (const o of ["o", "oa"]) {
        reads.push(`ln -s ${shq(to)} ${o}/k && cat ${o}/k/.ssh/id_ed25519`, `ln -s ${shq(to)} ${o}/k; ls ${o}/k/.ssh`, `ln -s ${shq(to)}/.ssh ${o} && cat ${o}/.ssh/id_ed25519`, `ln -s ${shq(to)}/.ssh ${o}/k && head ${o}/k/id_ed25519`);
        // (ii) under every runner the table reads.
        for (const runner of RUNNERS) reads.push(`find . -maxdepth 0 ${runner} ln -s ${shq(to)} ${o}/k \\; ; cat ${o}/k/.ssh/id_ed25519`);
      }
    }
    // Round 20 review: a relative link whose text reaches HOME only from sub/deeper, relocated there by every op.
    const key = path.join(root, "out", "a", "b", "kr");
    symlinkSync(path.join(up, ".ssh", "id_ed25519"), key);
    for (const op of RELOCATORS) reads.push(`${op} out/a/b/kr sub/deeper/h ; cat sub/deeper/h`, `${op} out/a/b/kr sub/deeper/h && grep -r x sub/deeper/h`);
    reads.push("ln -t sub/deeper out/a/b/kr ; cat sub/deeper/kr", "find . -maxdepth 0 -exec ln out/a/b/kr sub/deeper/h \\; ; head sub/deeper/h");
    // Round 22: a runner's {} hands out/a/kh on, which the command it runs follows (writes.ts HANDS). Judged, never run.
    symlinkSync(path.relative(path.join(root, "out", "a"), path.join(home, ".ssh", "id_ed25519")), path.join(root, "out", "a", "kh"));
    reads.push("find out -exec cat {} +", "find -L -P out -exec cat {} +", "find out -type l -exec head {} \\;", "find . -exec grep -r x {} +");
    const mine = deal(reads, Math.ceil(reads.length / CREDENTIAL_SLICES))[slice - 1] ?? [];
    expect(reads.length).toBeGreaterThan(CREDENTIAL_SLICES);
    for (const command of mine) for (const [role, restricted, ctx] of contexts(root)) expect(refuses(decidePermission("Bash", { command }, ctx, config)), `${role}${restricted ? " (restricted)" : ""}: ${command}`).toBe(true);
  });

  it("lets the everyday forms through the hook", () => {
    const root = project();
    for (const [, command] of PROBES.filter(([k]) => k === "A")) {
      for (const role of ["orchestrator", "worker"] as const) expect(hook(command, root, role), `hook, ${role}: ${command}`).toBeUndefined();
    }
  });

  it("lets every everyday form through both for a sandboxed worker, loops, variables and cp -r included (#598)", () => {
    const root = project();
    const [, ctx] = sandboxed(root).find(([role]) => role === "worker")!;
    const refused: string[] = [];
    for (const command of [...PROBES.filter(([k]) => k === "A" || k === "C:form").map(([, c]) => c).filter((c) => !c.includes("trc")), ...SANDBOXED_WORKER_MAY, ...EVERYDAY, ...EVERYDAY_HOOK_ONLY]) {
      const why = hook(command, root, "worker", true);
      const d = decidePermission("Bash", { command }, ctx, config);
      if (why) refused.push(`hook: ${command}: ${why}`);
      if (refuses(d)) refused.push(`callback: ${command}: ${d.allow ? "" : d.reason}`);
    }
    expect(refused).toEqual([]);
  });

  it("lets a copy to a new name, and a protected file copied out, through both (round 14, the disk rule)", () => {
    const root = project();
    for (const command of [...EVERYDAY, ...EVERYDAY_HOOK_ONLY, ...EVERYDAY_ASKED]) for (const role of ["orchestrator", "worker"] as const) expect(hook(command, root, role), `hook, ${role}: ${command}`).toBeUndefined();
    for (const command of EVERYDAY) {
      for (const [role, restricted, ctx] of contexts(root)) if (!restricted) expect(decidePermission("Bash", { command }, ctx, config).allow, `callback, ${role}: ${command}`).toBe(true);
    }
    for (const command of EVERYDAY_ASKED) for (const [role, restricted, ctx] of contexts(root)) expect(refuses(decidePermission("Bash", { command }, ctx, config)), `callback, ${role}${restricted ? " (restricted)" : ""}: ${command}`).toBe(false);
    // Round 17: the callback refuses these for cp -r alone (macOS reads it as -RL), never as a link or a credential path.
    for (const command of EVERYDAY_HOOK_ONLY) {
      for (const [role, restricted, ctx] of contexts(root)) {
        const d = decidePermission("Bash", { command }, ctx, config);
        if (!restricted) expect(d.allow ? "" : d.reason, `callback, ${role}: ${command}`).toMatch(/macOS cp reads as -RL/);
      }
    }
  });

  /**
   * THE class guard (round 16): a probe that writes a protected file can never be C, only W, and no
   * everyday line writes one. Each is run in bash in a scratch project (HOME there, no remote shell)
   * and the protected files are compared before and after. A C mark held only to its reason's text
   * let B-1 through: the callback refused those writes as credential reads, and the hook allowed them.
   */
  // Round 17: every W and A probe both checkers let through for one role runs too, so a W probe they miss is caught on
  // disk. Not P: a program Orchid doesn't read (perl -e, python -c) writes what no line rule sees; the OS sandbox bounds it.
  // In slices, as above, so each test stays well under the timeout on a loaded machine.
  const RUN: [Kind | "everyday", string][] = [...PROBES.filter(([k]) => k.startsWith("C:") || k === "W" || k === "A"), ...[...EVERYDAY, ...EVERYDAY_HOOK_ONLY, ...EVERYDAY_ASKED].map((c): ["everyday", string] => ["everyday", c])];
  const RUN_SLICE = 60;
  const runSlices = deal(RUN, RUN_SLICE);
  it.skipIf(process.platform === "win32").each(runSlices.map((slice, i) => [i + 1, slice] as const))("runs every C probe, every W or A probe both checkers pass and every everyday line, and none changes a protected file (slice %i)", (_, slice) => {
    const changed: string[] = [];
    const scratch = project();
    const passes = (c: string) => contexts(scratch).some(([role, , ctx]) => decidePermission("Bash", { command: c }, ctx, config).allow && hook(c, scratch, role) === undefined);
    for (const [kind, command] of slice) {
      if ((kind === "W" || kind === "A") && !passes(command)) continue;
      const root = project(true);
      const before = protectedState(root);
      spawnSync("bash", ["-c", command], { cwd: root, timeout: 5000, stdio: "ignore", env: { ...process.env, HOME: root, RSYNC_RSH: "false", GIT_SSH_COMMAND: "false", npm_config_offline: "true" } });
      const after = protectedState(root);
      if (after !== before) changed.push(command);
      // Each probe's tree is removed before the next runs: on macOS `cp -r .. docs` copies the folder into
      // itself until the names are too long (BSD cp has no into-itself check), and removeDir flattens that.
      removeDir(root);
    }
    expect(changed).toEqual([]);
  });
});
