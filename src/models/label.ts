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
