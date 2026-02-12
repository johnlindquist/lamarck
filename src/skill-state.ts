import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ensureDir, now } from "./utils.js";

export const SkillAnalysisStateSchema = z.object({
  skillName: z.string(),
  lastRunAt: z.string().optional(),
  analyzedSessions: z.array(z.string()).default([]),
  totalRuns: z.number().default(0),
});
export type SkillAnalysisState = z.infer<typeof SkillAnalysisStateSchema>;

export function resolveSkillStatePath(storeDir: string, skillName: string): string {
  return path.join(storeDir, "skill-analysis", skillName, "state.json");
}

export async function loadSkillState(statePath: string): Promise<SkillAnalysisState | null> {
  if (!fs.existsSync(statePath)) return null;

  try {
    const raw = await fs.promises.readFile(statePath, "utf-8");
    const parsed = JSON.parse(raw);
    return SkillAnalysisStateSchema.parse(parsed);
  } catch {
    return null;
  }
}

export async function saveSkillState(
  statePath: string,
  state: SkillAnalysisState
): Promise<void> {
  await ensureDir(path.dirname(statePath));
  state.lastRunAt = now();
  state.totalRuns += 1;
  await fs.promises.writeFile(statePath, JSON.stringify(state, null, 2), "utf-8");
}
