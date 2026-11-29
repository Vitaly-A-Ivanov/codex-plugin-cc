import fs from "node:fs";
import path from "node:path";

export function resolvePlanReviewPath(cwd, filename) {
  if (filename !== undefined) {
    const plan = path.resolve(cwd, filename);
    if (!fs.statSync(plan, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Plan file not found: ${plan}`);
    }
    return plan;
  }

  const directory = path.join(cwd, "docs", "superpowers", "plans");
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    entries = [];
  }

  const plans = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map(({ name }) => ({ name, mtime: fs.statSync(path.join(directory, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  if (!plans.length) {
    throw new Error(`No Markdown plans found in ${directory}. Pass the path to a plan file.`);
  }
  return path.join(directory, plans[0].name);
}
