/** Python normalizes package punctuation (PEP 503). Other registries can have both a-b and a_b. */
export const pyName = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-");
export const packageKey = (name: string) => name.startsWith("pypi:") ? "pypi:" + pyName(name.slice(5)) : name;
export const dependencyTag = (name: string) => `dependency:${name}`;
export const dependencyName = (subject?: string | null) => /^dependency:(.+)$/i.exec(subject ?? "")?.[1];

const lead = (name: string) => `Add the dependency ${name} to this project?`;

/** Only a confirmation with the package and scope visible to the owner can authorize an addition. */
export function dependencyConfirmation(subject: string | null, text: string, kind: string) {
  if (!subject || !/^dependency:/i.test(subject)) return { subject, text };
  const raw = dependencyName(subject);
  if (!raw || !/^(?:(?:pypi|cargo|go):)?[A-Za-z0-9@][\w@./~-]*$/.test(raw)) throw new Error("Use --about dependency:<package> with one package name.");
  const name = packageKey(raw);
  const prompt = `Add the dependency ${raw}?`;
  if (kind !== "confirm" || !text.startsWith(prompt)) {
    throw new Error(`Ask with --type confirm and start the question with "${prompt}" followed by the version, licence, upkeep and cost of writing it by hand.`);
  }
  return { subject: dependencyTag(name), text: lead(name) + text.slice(prompt.length) };
}

export function confirmedPackage(q: { subject: string | null; text: string; kind?: string }): string | undefined {
  const name = dependencyName(q.subject);
  return name && q.kind === "confirm" && q.text.startsWith(lead(name)) ? name : undefined;
}
