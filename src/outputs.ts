import fs from "node:fs/promises";
import path from "node:path";
import * as clack from "@clack/prompts";
import type { ReviewResult } from "./review.js";

export async function writeReviewOutputs(outputs: ReviewResult["outputs"]): Promise<void> {
  if (outputs.local) {
    const s = clack.spinner();
    s.start("Writing local output…");
    try {
      const dir = path.dirname(outputs.local.path);
      await fs.mkdir(dir, { recursive: true });

      // Append to existing file if it exists
      let existing = "";
      try {
        existing = await fs.readFile(outputs.local.path, "utf-8");
      } catch {
        // File doesn't exist yet, that's fine
      }

      const separator = existing.length > 0 ? "\n---\n\n" : "";
      await fs.writeFile(outputs.local.path, existing + separator + outputs.local.markdown, "utf-8");
      s.stop(`Updated ${outputs.local.path}`);
    } catch (error) {
      s.stop(`Failed to write local file: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (outputs.clipboard) {
    const s = clack.spinner();
    s.start("Copying to clipboard…");
    try {
      const { default: clipboardy } = await import("clipboardy");
      await clipboardy.write(outputs.clipboard.markdown);
      s.stop("Copied to clipboard");
    } catch (error) {
      // Clipboard may not work in headless environments
      s.stop(`Clipboard unavailable: ${error instanceof Error ? error.message : String(error)}`);
      process.stdout.write(outputs.clipboard.markdown);
      clack.log.info("Printed clipboard content to stdout instead.");
    }
  }

  if (outputs.stdout) {
    process.stdout.write("\n" + outputs.stdout.markdown + "\n");
  }
}
