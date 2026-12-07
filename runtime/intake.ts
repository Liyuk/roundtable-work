/** Poll GitHub for admissible work — implemented in D6. */

export interface PollHook {
  polled?: { value: boolean };
}

export async function poll(hook: PollHook = {}): Promise<void> {
  if (hook.polled) hook.polled.value = true;
}

export type MergeTier = "auto-silent" | "approve-first";

export interface IntakeComment {
  body: string;
}

export interface IntakeIssue {
  body: string;
  labels: readonly string[];
  comments?: readonly IntakeComment[];
}

export interface IntakeSettings {
  merge: {
    autoPaths: readonly string[];
    safetyPaths: readonly string[];
  };
}

/** Remove HTML comments (`<!--` … `-->`) from issue text before any prompt is built. */
export function stripHtmlComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("<!--", i);
    if (start === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const end = text.indexOf("-->", start + 4);
    if (end === -1) {
      break;
    }
    i = end + 3;
  }
  return out;
}

/** Build role prompt text from an issue. Labels and tier are not read from this string. */
export function buildPrompt(issue: IntakeIssue): string {
  const parts = [issue.body, ...(issue.comments ?? []).map((c) => c.body)];
  return stripHtmlComments(parts.join("\n\n"))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function pathMatches(pattern: string, filePath: string): boolean {
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return filePath === prefix || filePath.startsWith(`${prefix}/`);
  }
  return filePath === pattern;
}

/** Minimal path-derived tier for D4; full tier rules land in D9. */
export function mergeTier(
  changedPaths: readonly string[],
  settings: IntakeSettings,
): MergeTier {
  const { autoPaths, safetyPaths } = settings.merge;
  for (const filePath of changedPaths) {
    if (safetyPaths.some((p) => pathMatches(p, filePath))) {
      return "approve-first";
    }
  }
  for (const filePath of changedPaths) {
    if (!autoPaths.some((p) => pathMatches(p, filePath))) {
      return "approve-first";
    }
  }
  return "auto-silent";
}

export function intakeSnapshot(
  issue: IntakeIssue,
  opts: { changedPaths: readonly string[]; settings: IntakeSettings },
): { prompt: string; labels: string[]; tier: MergeTier } {
  return {
    prompt: buildPrompt(issue),
    labels: [...issue.labels],
    tier: mergeTier(opts.changedPaths, opts.settings),
  };
}