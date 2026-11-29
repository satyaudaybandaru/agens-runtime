import { Bot, Box, Boxes, Clapperboard, Code2, FlaskConical, Globe2, type LucideIcon } from "lucide-react";

function iconFor(name: string): LucideIcon {
  const value = name.toLowerCase();
  if (/(python|dev|code|node|react|go)/.test(value)) return Code2;
  if (/(web|browser|market|shop)/.test(value)) return Globe2;
  if (/(video|media|film|anim|manim)/.test(value)) return Clapperboard;
  if (/(robot|ros|sim)/.test(value)) return Bot;
  if (/(research|llm|ml|data|science|lab)/.test(value)) return FlaskConical;
  if (/(box|container|docker)/.test(value)) return Box;
  return Boxes;
}

export function EnvironmentIcon({ name, size = 18 }: { name: string; size?: number }) {
  const Icon = iconFor(name);
  return <Icon size={size} strokeWidth={1.7} aria-hidden="true" />;
}
