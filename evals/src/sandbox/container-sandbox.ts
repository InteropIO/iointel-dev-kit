import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Evals } from "../shared/contracts.js";
import type { DockerCli, DockerRunOptions } from "./docker-cli.js";
import { allowedHosts, type IsolationConfig } from "./isolation-config.js";
import { imageTag, type RunnerImageSpec } from "./runner-image.js";

/** Label keys on everything the engine creates (set in docker/compose.yaml), for the leftover sweep. */
export const LABELS = {
  run: "iointel-evals.run",
  pid: "iointel-evals.pid",
  host: "iointel-evals.host",
} as const;

/** Shared by every runner container: npm's cache is content-addressed, so sharing it is safe. */
export const NPM_CACHE_VOLUME = "iointel-evals-npm-cache";

/** The file that describes the container environment, inside the image's build context. */
export const COMPOSE_FILE = "compose.yaml";

const ROOT = "/home/node/project";
const BUILD_TIMEOUT_MS = 20 * 60_000;
/** Left out of the copy a container's workdir gets on the host. */
const SNAPSHOT_EXCLUDES = ["node_modules"];

/** Environment variables an agent process may receive by name (credentials). */
export const CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
] as const;

/** Never forwarded into a container: they describe this machine, not the agent. */
const HOST_ONLY_ENV = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "PWD",
  "OLDPWD",
  "SHELL",
  "USER",
  "USERNAME",
  "HOSTNAME",
  "COMSPEC",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "NODE_OPTIONS",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
]);

/** What a run's agents need to authenticate inside a container. */
export interface CredentialPlan {
  /** Reasons the run can't start (e.g. no credential a container can use). */
  readonly problems: readonly string[];
  /** Host files copied into every runner container (box path is absolute). */
  readonly files: readonly { readonly host: string; readonly box: string }[];
  /** Lines worth printing once (e.g. which fallback is in use). */
  readonly notes: readonly string[];
}

export interface ContainerSandboxOptions {
  readonly docker: DockerCli;
  /** evals/docker (the build context, holding compose.yaml) and the agent CLI versions. */
  readonly image: RunnerImageSpec;
  readonly config: IsolationConfig;
  /** Host folder for each run's copy of its workdir (the snapshot). */
  readonly workdirRoot: string;
  /** Keep the host snapshot after the run (--keep-workdirs). */
  readonly keep?: boolean;
  /** Decides how the targets' agents authenticate; called once in start(). */
  readonly credentials: (tools: readonly string[]) => CredentialPlan;
  readonly log?: (line: string) => void;
  /** Fixed in tests; random otherwise. */
  readonly runId?: string;
  /** Whether a process of this machine is still alive (tests replace it). */
  readonly isAlive?: (pid: number) => boolean;
}

/**
 * --isolation container. The environment is docker/compose.yaml: one Compose project per eval run
 * holds an internal network whose only way out is an allowlisting proxy container. Each unit gets a
 * fresh container of the `runner` service on that network (the service is scaled up by one), removed
 * after its files are copied out. Work inside a container goes through `docker exec`. See README
 * "Container isolation".
 */
export class ContainerSandbox implements Evals.Sandbox.Provider {
  public readonly isolation = "container";
  public readonly runId: string;
  /** The Compose project of this eval run. */
  public readonly project: string;
  private readonly log: (line: string) => void;
  private readonly composeFile: string;
  private composeEnv: Record<string, string>;
  private proxy: EgressProxy | undefined;
  private credentialFiles: CredentialPlan["files"] = [];
  /**
   * Adding and removing runner containers one at a time: a unit's container is made by scaling the
   * service to "how many there are now, plus one", which only holds if nothing changes in between.
   */
  private queue: Promise<unknown> = Promise.resolve();

  public constructor(private readonly options: ContainerSandboxOptions) {
    this.runId = options.runId ?? randomBytes(4).toString("hex");
    this.project = `iointel-evals-${this.runId}`;
    this.log = options.log ?? (() => {});
    this.composeFile = path.join(options.image.contextDir, COMPOSE_FILE);
    this.composeEnv = {
      ...options.image.buildArgs,
      EVAL_RUN_ID: this.runId,
      EVAL_RUN_PID: String(process.pid),
      EVAL_RUN_HOST: os.hostname(),
    };
  }

  /** Checks Docker and credentials, removes leftovers, builds the image, starts the proxy. */
  public async start(tools: readonly string[]): Promise<void> {
    const { docker } = this.options;
    const version = await docker.run(
      ["version", "--format", "{{.Server.Version}}"],
      { timeoutMs: 30_000 },
    );
    if (version.code !== 0)
      throw new Error(
        `--isolation container needs a running Docker daemon, and \`docker version\` failed. Start Docker Desktop and try again.\n${version.stderr.trim()}`,
      );
    const compose = await docker.run(["compose", "version"], {
      timeoutMs: 30_000,
    });
    if (compose.code !== 0)
      throw new Error(
        `--isolation container needs Docker Compose v2 (\`docker compose\`), which Docker Desktop includes.\n${compose.stderr.trim()}`,
      );

    const plan = this.options.credentials(tools);
    if (plan.problems.length) throw new Error(plan.problems.join("\n"));
    plan.notes.forEach((n) => this.log(n));
    this.credentialFiles = plan.files;

    await this.removeLeftovers();
    await this.ensureImage();
    await mustSucceed(
      docker.run(["volume", "create", NPM_CACHE_VOLUME]),
      "create the npm cache volume",
    );
    await mustSucceed(
      this.compose(["up", "--detach", "egress-proxy"]),
      "start the egress proxy",
    );
    this.proxy = new EgressProxy(docker, `${this.project}-egress-proxy-1`);
  }

  /** Removes the project: runner containers still running (e.g. on Ctrl-C), the proxy, the networks. Safe to call twice. */
  public async stop(): Promise<void> {
    if (!this.proxy) return;
    this.proxy = undefined;
    await this.serial(() =>
      this.compose(["down", "--volumes", "--remove-orphans"]),
    );
  }

  public async open({
    network,
  }: Evals.Sandbox.OpenOptions): Promise<Evals.Sandbox.Box> {
    const { docker, config } = this.options;
    if (!this.proxy) throw new Error("the container sandbox was not started");
    const hostRoot = await mkdtemp(
      path.join(this.options.workdirRoot, "project-"),
    );
    const keep = !!this.options.keep;
    let name: string | undefined;
    try {
      name = await this.serial(() => this.addRunner());
      const ip = await this.proxy.addressOf(name);
      await this.proxy.register(ip, allowedHosts(config, network));
      for (const file of this.credentialFiles)
        await docker.copyIn(name, file.host, file.box);
      return new ContainerBox(
        docker,
        name,
        ip,
        this.proxy,
        hostRoot,
        keep,
        () => this.removeRunner(name!),
      );
    } catch (err) {
      if (name) await this.removeRunner(name);
      await rm(hostRoot, { recursive: true, force: true });
      throw err;
    }
  }

  /**
   * npm run eval:shell: copies a kept workspace into a fresh runner container (same image, same
   * proxy, the global allowlist) and opens a shell there. The container goes away on exit; the kept
   * folder on the host is left as it was.
   */
  public async shell(hostWorkdir: string): Promise<number> {
    const box = (await this.open({ network: true })) as ContainerBox;
    try {
      await box.copyIn(hostWorkdir, box.workdir);
      return await box.interactive(["bash"]);
    } finally {
      await box.close();
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  /** The names of the run's runner containers. */
  private async runners(): Promise<string[]> {
    const listed = await mustSucceed(
      this.compose(["ps", "--all", "--format", "{{.Name}}", "runner"]),
      "list the runner containers",
    );
    return listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  /** Scales the runner service up by one; returns the new container's name (e.g. <project>-runner-3). */
  private async addRunner(): Promise<string> {
    const before = await this.runners();
    const up = await this.compose([
      "up",
      "--detach",
      "--no-recreate",
      "--no-deps",
      "--scale",
      `runner=${before.length + 1}`,
      "runner",
    ]);
    const added = (await this.runners()).filter((n) => !before.includes(n));
    if (up.code !== 0 || added.length !== 1) {
      if (added.length)
        await this.options.docker.run(["rm", "--force", "--volumes", ...added]);
      throw new Error(
        `Could not start a runner container: ${up.stderr.trim() || `${added.length} containers were created instead of 1`}`,
      );
    }
    return added[0]!;
  }

  private async removeRunner(name: string): Promise<void> {
    await this.serial(() =>
      this.options.docker.run(["rm", "--force", "--volumes", name]),
    );
  }

  /**
   * `docker compose` on this run's project, with the variables compose.yaml expects. The `unit`
   * profile is on, so `ps` and `down` include the runner containers.
   */
  private compose(args: readonly string[], options: DockerRunOptions = {}) {
    return this.options.docker.run(
      [
        "compose",
        "--ansi",
        "never",
        "--file",
        this.composeFile,
        "--project-name",
        this.project,
        "--profile",
        "unit",
        ...args,
      ],
      { ...options, env: { ...this.composeEnv, ...options.env } },
    );
  }

  /**
   * The runner image is tagged with a hash of its build context and the agent CLI versions, so it is
   * built (with compose.yaml's build settings) exactly when one of them changed.
   */
  private async ensureImage(): Promise<void> {
    const tag = await imageTag(this.options.image);
    this.composeEnv = { ...this.composeEnv, EVAL_RUNNER_IMAGE: tag };
    const existing = await this.options.docker.run(["image", "inspect", tag]);
    if (existing.code === 0) return;
    this.log(
      `Building the runner image ${tag} (first container run, or its inputs changed)…`,
    );
    const built = await this.compose(["build", "egress-proxy"], {
      timeoutMs: BUILD_TIMEOUT_MS,
    });
    if (built.code !== 0)
      throw new Error(
        `Building the runner image failed:\n${(built.stderr || built.stdout).slice(-4000)}`,
      );
  }

  /**
   * Removes containers and networks left by earlier eval runs on this machine whose process is gone
   * (Ctrl-C, a crash). Runs of other live processes, and other machines' resources, are left alone.
   */
  private async removeLeftovers(): Promise<void> {
    const { docker } = this.options;
    const isAlive = this.options.isAlive ?? processAlive;
    const stale = async (kind: "container" | "network") => {
      const listed = await docker.run([
        kind === "container" ? "ps" : "network",
        ...(kind === "container" ? ["--all"] : ["ls"]),
        "--filter",
        `label=${LABELS.run}`,
        "--format",
        `{{.ID}}\t{{.Label "${LABELS.pid}"}}\t{{.Label "${LABELS.host}"}}`,
      ]);
      return listed.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().split("\t"))
        .filter(
          ([id, pid, host]) =>
            !!id && host === os.hostname() && !isAlive(Number(pid)),
        )
        .map(([id]) => id!);
    };
    const containers = await stale("container");
    if (containers.length) {
      this.log(
        `Removing ${containers.length} container(s) left by an interrupted eval run.`,
      );
      await docker.run(["rm", "--force", "--volumes", ...containers]);
    }
    const networks = await stale("network");
    if (networks.length) await docker.run(["network", "rm", ...networks]);
  }
}

/**
 * The env entries of an agent's request that may enter the container: credentials by name, and
 * whatever the adapter or SDK set on top of this process's own environment. The host's own
 * environment (PATH, home folders, unrelated secrets) never does, nor any value that is a host path.
 */
export function forwardableEnv(
  env: Readonly<Record<string, string | undefined>>,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const credentials = new Set<string>(CREDENTIAL_ENV);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    if (credentials.has(name)) out[name] = value;
    else if (
      hostEnv[name] !== value &&
      !HOST_ONLY_ENV.has(name.toUpperCase()) &&
      !/^[A-Za-z]:[\\/]/.test(value)
    )
      out[name] = value;
  }
  return out;
}

class ContainerBox implements Evals.Sandbox.Box {
  public readonly isolation = "container";
  public readonly root = ROOT;
  public readonly workdir = `${ROOT}/work`;
  public readonly hostWorkdir: string;
  private static readonly PID_DIR = "/tmp";
  private spawned = 0;
  private finalLog: readonly Evals.Sandbox.NetworkRequest[] | undefined;

  public constructor(
    private readonly docker: DockerCli,
    private readonly container: string,
    private readonly ip: string,
    private readonly proxy: EgressProxy,
    private readonly hostRoot: string,
    public readonly kept: boolean,
    /** Removes the container (through the sandbox, which serializes it with new containers). */
    private readonly remove: () => Promise<void>,
  ) {
    this.hostWorkdir = path.join(hostRoot, "work");
  }

  public resolve(rel: string): string {
    return path.posix.resolve(this.workdir, rel.replaceAll("\\", "/"));
  }

  public async exec(
    file: string,
    args: readonly string[],
    options: Evals.Sandbox.ExecOptions = {},
  ): Promise<Evals.Sandbox.ExecResult> {
    // The head is kept: callers such as the diff truncate from the start, like execFile's output.
    const result = await this.docker.run(
      [
        "exec",
        "--workdir",
        options.cwd ?? this.workdir,
        this.container,
        file,
        ...args,
      ],
      { keep: "head" },
    );
    if (result.code !== 0)
      throw new Error(
        `${file} ${args.join(" ")} exited ${result.code ?? "on timeout"}: ${result.stderr.trim()}`,
      );
    return { stdout: result.stdout, stderr: result.stderr };
  }

  /** `timeout` runs inside the container, so a timed-out command really stops there too. */
  public readonly shell: Evals.Commands.Runner = async (
    command,
    cwd,
    timeoutMs,
  ) => {
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const started = Date.now();
    const result = await this.docker.run(
      [
        "exec",
        "--workdir",
        cwd,
        this.container,
        "timeout",
        "--kill-after=10s",
        `${seconds}s`,
        "sh",
        "-c",
        `exec 2>&1\n${command}`,
      ],
      { timeoutMs: timeoutMs + 30_000 },
    );
    // 124/137 also mean "killed" for other reasons (the OOM killer exits 137), so the clock decides.
    const timedOut =
      result.code === null ||
      ((result.code === 124 || result.code === 137) &&
        Date.now() - started >= seconds * 1000 - 500);
    return {
      exitCode: timedOut ? null : result.code,
      output: (result.stdout + result.stderr).slice(-200_000),
    };
  };

  /**
   * Killing `docker exec` on the host doesn't stop what it started in the container, so each process
   * runs in its own session with its id in a pid file, and kill() also stops that whole group inside.
   */
  public spawn(request: Evals.Sandbox.SpawnRequest) {
    const env = forwardableEnv(request.env);
    const pidFile = `${ContainerBox.PID_DIR}/agent-${++this.spawned}.pid`;
    const child = this.docker.spawn(
      [
        "exec",
        "--interactive",
        "--workdir",
        request.cwd ?? this.workdir,
        // By name only: the values travel in the docker CLI's environment, not its arguments.
        ...Object.keys(env).flatMap((name) => ["--env", name]),
        this.container,
        "setsid",
        "--wait",
        "sh",
        "-c",
        'echo $$ > "$0" && exec "$@"',
        pidFile,
        request.command,
        ...request.args,
      ],
      { env },
    );
    const kill = child.kill.bind(child);
    child.kill = (signal?: NodeJS.Signals | number) => {
      void this.stopProcesses();
      return kill(signal);
    };
    return child;
  }

  public async stopProcesses(): Promise<void> {
    if (!this.spawned) return;
    await this.docker.run([
      "exec",
      this.container,
      "sh",
      "-c",
      `for f in ${ContainerBox.PID_DIR}/agent-*.pid; do [ -f "$f" ] && kill -KILL -- "-$(cat "$f")" 2>/dev/null; rm -f "$f"; done; true`,
    ]);
  }

  public copyIn(hostPath: string, boxPath: string): Promise<void> {
    return this.docker.copyIn(this.container, hostPath, boxPath);
  }

  public interactive(command: readonly string[]): Promise<number> {
    return this.docker.interactive([
      "exec",
      "--interactive",
      "--tty",
      "--workdir",
      this.workdir,
      this.container,
      ...command,
    ]);
  }

  public async readFile(boxPath: string): Promise<string | undefined> {
    const result = await this.docker.run(
      ["exec", this.container, "cat", boxPath],
      { keep: "head" },
    );
    return result.code === 0 ? result.stdout : undefined;
  }

  public async exists(boxPath: string): Promise<boolean> {
    const result = await this.docker.run([
      "exec",
      this.container,
      "test",
      "-e",
      boxPath,
    ]);
    return result.code === 0;
  }

  public async writeFile(boxPath: string, content: string): Promise<void> {
    await mustSucceed(
      this.docker.run(
        [
          "exec",
          "--interactive",
          this.container,
          "sh",
          "-c",
          'mkdir -p "$(dirname "$1")" && cat > "$1"',
          "sh",
          boxPath,
        ],
        { input: content },
      ),
      `write ${boxPath}`,
    );
  }

  public async sync(): Promise<void> {
    await rm(this.hostWorkdir, { recursive: true, force: true, maxRetries: 3 });
    await this.docker.copyOut(
      this.container,
      this.workdir,
      this.hostWorkdir,
      SNAPSHOT_EXCLUDES,
    );
  }

  public async networkLog(): Promise<readonly Evals.Sandbox.NetworkRequest[]> {
    return this.finalLog ?? (await this.proxy.readLog(this.ip));
  }

  public async close(): Promise<void> {
    // The log is read before the IP is released: a later container may get the same address.
    this.finalLog = await this.proxy.readLog(this.ip).catch(() => []);
    await this.proxy.forget(this.ip).catch(() => {});
    await this.remove();
    if (!this.kept)
      await rm(this.hostRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** The egress proxy container of one eval run (started by compose.yaml): per-container allowlists and logs. */
class EgressProxy {
  public constructor(
    private readonly docker: DockerCli,
    private readonly name: string,
  ) {}

  /** A unit container's IP (it is on the sandbox network only): how the proxy tells runs apart. */
  public async addressOf(container: string): Promise<string> {
    const result = await mustSucceed(
      this.docker.run([
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        container,
      ]),
      "read the runner container's address",
    );
    const ip = result.stdout.trim();
    if (!/^[0-9a-f.:]+$/i.test(ip))
      throw new Error(`unexpected container address "${ip}"`);
    return ip;
  }

  public async register(ip: string, allow: readonly string[]): Promise<void> {
    await mustSucceed(
      this.docker.run(
        [
          "exec",
          "--interactive",
          this.name,
          "sh",
          "-c",
          'mkdir -p /tmp/policies && cat > "/tmp/policies/$1.json"',
          "sh",
          ip,
        ],
        { input: JSON.stringify({ allow }) },
      ),
      "register the run's allowlist with the proxy",
    );
  }

  public async readLog(ip: string): Promise<Evals.Sandbox.NetworkRequest[]> {
    const result = await this.docker.run([
      "exec",
      this.name,
      "cat",
      `/tmp/logs/${ip}.jsonl`,
    ]);
    return result.code === 0 ? summarizeLog(result.stdout) : [];
  }

  public async forget(ip: string): Promise<void> {
    await this.docker.run([
      "exec",
      this.name,
      "rm",
      "-f",
      `/tmp/policies/${ip}.json`,
      `/tmp/logs/${ip}.jsonl`,
    ]);
  }
}

/** The proxy's JSON-lines log as one entry per host and verdict, blocked first, then by count. */
export function summarizeLog(text: string): Evals.Sandbox.NetworkRequest[] {
  const counts = new Map<string, Evals.Sandbox.NetworkRequest>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: { host?: unknown; allowed?: unknown };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry.host !== "string") continue;
    const allowed = entry.allowed === true;
    const key = `${allowed}|${entry.host}`;
    const prev = counts.get(key);
    counts.set(key, {
      host: entry.host,
      allowed,
      count: (prev?.count ?? 0) + 1,
    });
  }
  return [...counts.values()].sort(
    (a, b) =>
      Number(a.allowed) - Number(b.allowed) ||
      b.count - a.count ||
      a.host.localeCompare(b.host),
  );
}

async function mustSucceed<T extends { code: number | null; stderr: string }>(
  result: Promise<T>,
  what: string,
): Promise<T> {
  const r = await result;
  if (r.code !== 0)
    throw new Error(
      `Could not ${what}: ${r.stderr.trim() || `exit ${r.code}`}`,
    );
  return r;
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
