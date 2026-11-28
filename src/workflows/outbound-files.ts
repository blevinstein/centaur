import { basename } from "node:path";
import {
  OUTBOUND_FILE_BYTES,
  OUTBOUND_FILES_MAX,
  OUTBOUND_TOTAL_BYTES,
  type OutboundFile,
  outboundFileSchema,
} from "../poster-contract.js";
import { readWorkspaceFile } from "./workspace-file.js";

export interface OutboundFiles {
  files: OutboundFile[];
  /** How many named files were dropped; never which, or why. */
  skipped: number;
}

/** Reads the named workspace files within the per-file, per-reply and count limits; the rest are skipped. */
export async function readOutboundFiles(
  workspace: string,
  names: string[],
): Promise<OutboundFiles> {
  const files: OutboundFile[] = [];
  let total = 0;
  for (const name of names.slice(0, OUTBOUND_FILES_MAX)) {
    try {
      const { path, bytes } = await readWorkspaceFile(
        workspace,
        name,
        Math.min(OUTBOUND_FILE_BYTES, OUTBOUND_TOTAL_BYTES - total),
      );
      if (bytes.length === 0) continue;
      const file = outboundFileSchema.safeParse({
        filename: basename(path),
        data: bytes.toString("base64"),
      });
      if (!file.success) continue;
      total += bytes.length;
      files.push(file.data);
    } catch {}
  }
  return { files, skipped: names.length - files.length };
}
