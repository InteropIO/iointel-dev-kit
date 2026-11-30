// The runner image: built locally from evals/docker (compose.yaml's build settings), tagged by a
// content hash so it is rebuilt exactly when the Dockerfile, the proxy or the agent CLI versions change.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export const IMAGE_REPOSITORY = "iointel-evals-runner";

export interface RunnerImageSpec {
  /** The build context: evals/docker. */
  readonly contextDir: string;
  readonly buildArgs: Readonly<Record<string, string>>;
}

/**
 * The CLI versions the installed SDKs were built against: the Agent SDK's `claudeCodeVersion` and
 * the Codex SDK's `@openai/codex` dependency. Pinning the image to them keeps host and container
 * runs on the same agent versions.
 */
export async function agentCliVersions(
  evalsRoot: string,
): Promise<Record<string, string>> {
  // Read by path: the SDKs' "exports" don't expose their package.json to require.resolve.
  const readPkg = async (name: string) =>
    JSON.parse(
      await readFile(
        path.join(evalsRoot, "node_modules", name, "package.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
  const claude = await readPkg("@anthropic-ai/claude-agent-sdk");
  const codex = await readPkg("@openai/codex-sdk");
  const claudeVersion = claude.claudeCodeVersion;
  const codexVersion = (
    codex.dependencies as Record<string, string> | undefined
  )?.["@openai/codex"];
  if (typeof claudeVersion !== "string" || !codexVersion)
    throw new Error(
      "Cannot tell which Claude Code and Codex CLI versions the installed SDKs expect (run npm install in evals/).",
    );
  return { CLAUDE_CODE_VERSION: claudeVersion, CODEX_VERSION: codexVersion };
}

/** iointel-evals-runner:<12 hex chars of the context files and build args>. */
export async function imageTag(spec: RunnerImageSpec): Promise<string> {
  const hash = createHash("sha256");
  // compose.yaml is not part of the image, so editing it (e.g. limits) doesn't force a rebuild.
  const files = (await readdir(spec.contextDir))
    .filter((f) => f !== "compose.yaml")
    .sort();
  for (const file of files) {
    hash.update(file);
    // Line endings normalised, so a Windows checkout hashes like a Linux one.
    hash.update(
      (await readFile(path.join(spec.contextDir, file), "utf8")).replace(
        /\r\n/g,
        "\n",
      ),
    );
  }
  hash.update(JSON.stringify(Object.entries(spec.buildArgs).sort()));
  return `${IMAGE_REPOSITORY}:${hash.digest("hex").slice(0, 12)}`;
}
