// isolation.json: the network allowlist for --isolation container. Everything else about the
// containers (hardening, resource limits, networks) is in docker/compose.yaml.
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { EvalSetupError } from "../engine/errors.js";

/** A host name ("github.com") or a subdomain wildcard ("*.example.com", which does not match example.com). */
export const hostPattern = z
  .string()
  .regex(
    /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i,
    'hosts are names like "github.com" or "*.example.com" (no scheme, port or path)',
  );

const configSchema = z
  .object({
    $comment: z.string().optional(),
    /** The hosts every container run may reach. */
    allow: z.array(hostPattern),
  })
  .strict();

export type IsolationConfig = z.infer<typeof configSchema>;

export async function loadIsolationConfig(
  file: string,
): Promise<IsolationConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    throw new EvalSetupError(`Cannot read ${file}: ${(err as Error).message}`);
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success)
    throw new EvalSetupError(
      `${file} is invalid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
    );
  return parsed.data;
}

/** The hosts a run may reach: isolation.json's allowlist. There is no fully open setting. */
export function allowedHosts(config: IsolationConfig): string[] {
  return [...new Set(config.allow.map((h) => h.toLowerCase()))];
}
