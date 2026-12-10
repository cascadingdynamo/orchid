/**
 * Task ids Orchid makes itself (#428 review, H1). Their generators count or key by these forms, and
 * some of them carry authority: a finish task is admitted under its stream's approved work, a
 * pre-merge finding is a fix round. A task filed or proposed with one of these ids could make a
 * generator fail ("already exists") or pass as Orchid's own work, so nobody files one by hand, and
 * an agent does not rewrite one. The one place the reserved forms are listed.
 */
const RESERVED: { form: RegExp; what: string }[] = [
  { form: /-finish-/, what: "a finish task's (src/streams/finish.ts)" },
  { form: /^PRE-/, what: "a pre-merge review finding's (src/streams/blind-review.ts)" },
  { form: /^REV-/, what: "a post-merge review finding's (src/streams/blind-review.ts)" },
  { form: /-sync-/, what: "a merge-main task's (src/streams/merge.ts)" },
];

/** Why `id` can't be given by hand, or undefined when it is free to use. */
export function reservedIdReason(id: string): string | undefined {
  const r = RESERVED.find((x) => x.form.test(id));
  return r ? `the id ${id} has the form of ${r.what}, which Orchid makes itself. Choose another id` : undefined;
}

/** Whether Orchid made the task itself, by its id's form. */
export const isGeneratedId = (id: string) => reservedIdReason(id) !== undefined;
