/**
 * A model's short name for a badge: "claude-opus-5-5" is "Opus 5.5", the alias "sonnet" is
 * "Sonnet". Provider prefixes, dates and context suffixes are left out; a name Orchid does not
 * recognise is shown as it is, cut to fit.
 */
export function modelLabel(model: string): string {
  const name = model.trim().toLowerCase().replace(/\[.*?\]$/, "");
  const family = (f: string) => f.charAt(0).toUpperCase() + f.slice(1);
  if (/^(haiku|sonnet|opus|fable)$/.test(name)) return family(name);
  const m = /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:-v\d.*)?$/.exec(name) ?? /claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?/.exec(name);
  if (m) return `${family(m[1]!)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
  return model.length > 18 ? `${model.slice(0, 17)}…` : model;
}

/**
 * Plain words for the topic a model declined work on (Claude Code's api_refusal_category, an open
 * string such as "cyber" or "bio"). A category Orchid doesn't know is left out, never shown raw.
 */
const DECLINE_TOPICS: Record<string, string> = {
  cyber: "security-sensitive",
  bio: "biology-sensitive",
  chem: "chemistry-sensitive",
  cbrn: "weapons-sensitive",
};

/** "Fable declined this work as security-sensitive": what a decline is called wherever the owner reads it. */
export function declinedText(from: string, category?: string | null): string {
  const topic = category ? DECLINE_TOPICS[category.trim().toLowerCase()] : undefined;
  return `${modelLabel(from)} declined this work${topic ? ` as ${topic}` : ""}`;
}

/** `orchid status`'s line: "Models: orchestrator Opus 5.5, Parser Sonnet 5." Undefined with nothing to say. */
export function modelsLine(inUse: { orchestrator?: { model: string }; streams: { name: string; model: { model: string } }[] }): string | undefined {
  const parts = [...(inUse.orchestrator ? [`orchestrator ${modelLabel(inUse.orchestrator.model)}`] : []), ...inUse.streams.map((s) => `${s.name} ${modelLabel(s.model.model)}`)];
  return parts.length ? `Models: ${parts.join(", ")}.` : undefined;
}
