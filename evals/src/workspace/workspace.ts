import path from "node:path";
import type { Evals } from "../shared/contracts.js";
import type { GitWorkspaceOptions } from "../shared/types.js";
import { HostSandbox } from "../sandbox/host-sandbox.js";

/**
 * Opens a fresh box per run (a temp folder, or a container), seeds its workdir, installs the skill
 * where the tool discovers it, and commits the starting state to a throwaway git repo so the final
 * diff is exact. The diff is taken against that commit's hash, not HEAD, so it still holds if the
 * agent commits. Everything goes through the box, so the same steps work on the host and in a container.
 *
 * Not a singleton: each instance is bound to a skill folder and an evals folder, and tests
 * create one per isolated environment. The CLI creates one per eval run.
 */
export class GitWorkspaceManager implements Evals.Workspace.Manager {
  private static readonly IGNORED: readonly string[] = [
    "node_modules/",
    "dist/",
    ".angular/",
  ];
  private static readonly DIFF_EXCLUDES: readonly string[] = [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
  ];
  private static readonly MAX_DIFF_CHARS = 200_000;
  private static readonly GIT_CONFIG: readonly string[] = [
    "-c",
    "user.name=eval",
    "-c",
    "user.email=eval@localhost",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.autocrlf=false",
  ];

  private readonly sandbox: Evals.Sandbox.Provider;
  public readonly isolation: Evals.Sandbox.Isolation;

  public constructor(private readonly options: GitWorkspaceOptions) {
    this.sandbox =
      options.sandbox ??
      new HostSandbox({
        ...(options.workdirRoot ? { workdirRoot: options.workdirRoot } : {}),
        ...(options.keep ? { keep: options.keep } : {}),
      });
    this.isolation = this.sandbox.isolation;
  }

  public async start(tools: readonly string[]): Promise<void> {
    await this.sandbox.start?.(tools);
  }

  public async stop(): Promise<void> {
    await this.sandbox.stop?.();
  }

  public async prepare({
    baseProject,
    skillInstallPath,
    withSkill,
  }: Evals.Workspace.PrepareOptions): Promise<Evals.Workspace.Prepared> {
    const box = await this.sandbox.open();
    try {
      await this.seed(box, baseProject);
      await GitWorkspaceManager.ensureGitignore(box);
      const skillRel = skillInstallPath.replaceAll("\\", "/");
      if (withSkill)
        await box.copyIn(this.options.skillDir, box.resolve(skillRel));

      await GitWorkspaceManager.git(box, ["init", "-q"]);
      await GitWorkspaceManager.git(box, ["add", "-A"]);
      await GitWorkspaceManager.git(box, [
        "commit",
        "-q",
        "--no-verify",
        "--allow-empty",
        "-m",
        "eval: starting state",
      ]);
      const start = (
        await GitWorkspaceManager.git(box, ["rev-parse", "HEAD"])
      ).stdout.trim();

      return {
        workdir: box.workdir,
        box,
        kept: box.kept,
        diff: () => GitWorkspaceManager.diff(box, start, skillRel),
        cleanup: () => box.close(),
      };
    } catch (err) {
      await box.close().catch(() => {});
      throw err;
    }
  }

  /** Copies the case's base project into the workdir; without one the workdir starts empty. */
  private async seed(
    box: Evals.Sandbox.Box,
    baseProject: Evals.Workspace.BaseProject | undefined,
  ): Promise<void> {
    if (!baseProject) return; // ensureGitignore always writes .gitignore, creating the workdir
    // Relative to the evals folder, and may lead out of it ("../../other-repo/app").
    await box.copyIn(
      path.resolve(this.options.evalsRoot, baseProject.localPath),
      box.workdir,
    );
  }

  /** Everything that differs from the starting commit, committed by the agent or not. */
  private static async diff(
    box: Evals.Sandbox.Box,
    start: string,
    skillRel: string,
  ): Promise<string> {
    const max = GitWorkspaceManager.MAX_DIFF_CHARS;
    await GitWorkspaceManager.git(box, ["add", "-A"]);
    const excludes = [
      ...GitWorkspaceManager.DIFF_EXCLUDES.map((f) => `:(exclude,glob)**/${f}`),
      `:(exclude)${skillRel}`,
    ];
    const { stdout } = await GitWorkspaceManager.git(box, [
      "diff",
      "--cached",
      "--no-color",
      start,
      "--",
      ".",
      ...excludes,
    ]);
    return stdout.length > max
      ? `${stdout.slice(0, max)}\n[diff truncated at ${max} characters]`
      : stdout;
  }

  private static async ensureGitignore(box: Evals.Sandbox.Box): Promise<void> {
    const file = box.resolve(".gitignore");
    const existing = (await box.readFile(file)) ?? "";
    const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const missing = GitWorkspaceManager.IGNORED.filter(
      (p) =>
        !lines.has(p) &&
        !lines.has(p.replace(/\/$/, "")) &&
        !lines.has(`/${p}`),
    );
    if (missing.length)
      await box.writeFile(
        file,
        `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`,
      );
  }

  private static git(box: Evals.Sandbox.Box, args: readonly string[]) {
    return box.exec("git", [...GitWorkspaceManager.GIT_CONFIG, ...args]);
  }
}
