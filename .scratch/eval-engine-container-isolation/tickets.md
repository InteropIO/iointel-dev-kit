# Eval engine: container isolation tickets

Source: the design session on improving eval-engine isolation (Docker, informed by research on sandcastle and alternatives). Tickets are tracer-bullet slices in dependency order. After 02, tickets 03–07 can run in parallel.

## Agreed design (reference for every ticket)

- **Mode:** `--isolation host|container`, default `host`. Host mode is unchanged, including the Claude workdir guard and the fake-adapter tests. The default switches only once container mode is proven.
- **Goals:** reproducible toolchain and clean filesystem, host protection, and real (OS-enforced) network control. Runs locally on Windows and macOS via Docker Desktop, designed so Linux CI works without changes.
- **Backend:** the Docker CLI driven by spawning `docker`, with no new npm dependency. One runner image is built locally from a Dockerfile in the eval package and rebuilt automatically when its content hash changes. There is no registry.
- **What runs in the box:** the whole unit runs in a container: template setup, the git starting-state commit, the agent, check commands and the diff. The host only orchestrates. The judge stays on the host and reads a copied-out snapshot.
- **Agent launch:** the SDKs stay on the host. Claude uses the Agent SDK's custom-spawn hook; Codex uses the SDK's executable-path override pointing at a wrapper. Both launch the CLI with `docker exec -i`. Only an explicit list of named environment variables is forwarded, never the whole host environment.
- **Containment inside the box:** the Claude path guard is off (`canUseTool` still answers `AskUserQuestion` from `reply`), and Codex runs with `danger-full-access`. Both agents sit behind the same boundary.
- **Network:** an internal Docker network whose only exit is a proxy container that enforces a host allowlist.
- **Credentials:** an env-var credential (`CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) is used first. Otherwise the host's Claude `.credentials.json` is copied into the container home. Otherwise preflight fails with a `claude setup-token` message, which is what macOS always gets because its login is in the Keychain. Target state: env-var only. Document this.
- **Fresh container per unit:** one per case × target × run, from the cached image. There is no in-place reuse, because leftover state (`/tmp`, `~`, global installs, agent session files, background processes) would break reproducibility.

---

# 01: Process-launcher seam (no behaviour change)

**What to build:** Make "where does this process run" an injectable dependency, so container mode can be added without touching run logic. This covers the Claude adapter's CLI process, the Codex adapter's CLI process, check commands, template materialization, and workspace git/file operations. The host implementation is the only one, and the engine behaves exactly as today.

**Blocked by:** None (can start immediately).

**Status:** implemented (not committed)

- [x] One seam covers everything the unit runner starts or touches in the workspace (agent process, check commands, template setup, git starting commit and diff, file copy in/out).
- [x] The host implementation is the default and reproduces current behaviour; the Claude guard and Codex `workspace-write` sandbox are unchanged in host mode.
- [x] Flow extraction and trigger detection take the agent-visible workdir path from the seam, not from a host path assumption, so a different in-box path (e.g. `/work`) is possible later.
- [x] All existing engine tests pass unchanged; the fake adapter and fake judge still work without Docker.
- [x] Typecheck passes for both tsconfig projects.

---

# 02: Tracer: a Claude task case runs fully inside a container

> **Verified on real Docker (Windows):** the image build, write containment, the official template fetched through the proxy, git and diff in the container, the allow/block/direct-egress behaviour with the log, and a real Claude Code run (login file copied in) that triggered the skill through the proxy.

**What to build:** A skill author runs `npm run eval -- --isolation container` and a Claude Code case (answer or task, with template setup and check commands) runs end to end inside a fresh container per unit. The results are the same as host mode: verdict, checks, judge grade, diff and transcript, plus a record of which isolation mode was used. Outbound traffic is restricted to a global allowlist.

**Blocked by:** 01.

**Status:** implemented (not committed)

- [x] `--isolation host|container` CLI flag, default `host`; each run record and summary records `isolation`, and baseline comparison never mixes host and container results.
- [x] Runner image (Node LTS, git, Claude Code CLI pinned to the version the Agent SDK expects) is built locally from the eval package's Dockerfile; it is rebuilt when the Dockerfile's content hash changes and reused otherwise.
- [x] Each unit gets a fresh container. The workdir lives in the container's own filesystem (not a bind mount): template or local fixture setup, skill install, git starting commit, agent run, check commands and the diff all happen inside it.
- [x] Container hardening: non-root user, `--cap-drop ALL`, read-only root filesystem with writable workdir and `/tmp`.
- [x] The Claude CLI is launched with `docker exec -i` through the Agent SDK's custom-spawn hook. Streaming, `maxTurns`, the timeout and `AskUserQuestion` replies all still work. The path guard is off in container mode.
- [x] Only named environment variables are forwarded into the container. Credentials are resolved in order: env var, then a copy of the host `.credentials.json` into the container home, then a preflight failure telling the user to run `claude setup-token`. A code comment and the README note that env-var only is the target.
- [x] Networking: an internal Docker network whose only exit is an allowlisting proxy container. The proxy is configured from a global allowlist in a new `isolation.json`, with defaults: Anthropic API, OpenAI API, npm registry, github.com, codeload.github.com, docs-ai.interop.io.
- [x] After the agent and checks finish, the diff and a workdir snapshot (with `.git`, without `node_modules`) are copied out to the usual workdir root. A judge with `workspaceAccess` reads that snapshot. Then the container is removed.
- [x] Preflight in container mode fails fast with a clear message when Docker is not running or the image build fails.
- [x] Unit tests use a fake `docker` launcher and need no Docker. They assert the generated arguments: forwarded env names only, hardening flags, network, and image tag.
- [x] Opt-in contract test (needs Docker and a credential): a write outside the workdir does not reach the host, and an allowlisted request succeeds.
- [x] The spec no longer lists "Docker isolation" as out of scope and gains user stories for container mode; the README isolation table gains a container column and an `isolation.json` reference.

---

# 03: Codex in container mode

> **Implementation note:** the Codex SDK's executable-path override spawns its path directly, with no shell. On Windows that has to be a real binary, so a wrapper script can't be used. In container mode the adapter instead runs `codex exec --experimental-json` in the container itself, with the same arguments the SDK builds, and reads the same JSON events. Host mode still goes through the SDK. The Codex contract test exists but has not been run, because no `OPENAI_API_KEY` is set.

**What to build:** Codex targets run under `--isolation container` with the same boundary as Claude, so a Claude-vs-Codex comparison in container mode isn't skewed by different containment.

**Blocked by:** 02.

**Status:** implemented (not committed)

- [x] The runner image also contains the Codex CLI, pinned to the version the Codex SDK expects.
- [x] The Codex SDK's executable-path override points at a wrapper that launches the CLI with `docker exec -i` in the unit's container. Streaming events, the timeout and cost estimation work as in host mode.
- [x] In container mode Codex runs with `danger-full-access` and an empty home inside the container; host mode keeps `workspace-write`.
- [x] `OPENAI_API_KEY` is forwarded by name only; preflight reports a missing key as today.
- [x] Trigger detection (`SKILL.md` read) and flow extraction work with the in-container workdir path.
- [x] Unit test with the fake `docker` launcher; opt-in contract test showing a write outside the workdir does not reach the host.
- [x] README isolation table updated for Codex in container mode.

---

# 04: Per-case network settings and the proxy log in reports

**What to build:** A case's `network` setting is enforced by the proxy in container mode, and the author can see exactly which hosts the agent contacted and which were blocked.

**Blocked by:** 02.

**Status:** implemented (not committed)

- [x] The case schema accepts `network: true | false | { allow: string[] }` (default `true`). In container mode:
  - `true` means the global allowlist;
  - `false` means the model APIs and npm registry only;
  - `{ allow }` means the global allowlist plus those hosts.
  - There is no fully-open mode.
- [x] Host mode keeps its current behaviour. `{ allow }` is treated as `true` there, and the README says it is only enforced in container mode.
- [x] Requests to non-allowlisted hosts fail fast (no hang until the timeout) and are logged by the proxy per unit.
- [x] The run report and case markdown show the per-run proxy log: allowed and blocked hosts with counts.
- [x] The meaning of `mustFetch` is unchanged; it still comes from the transcript, not the proxy log.
- [x] Unit tests for allowlist matching and the three network forms; opt-in contract tests showing a blocked host fails and is logged, and an allowed host works.
- [x] README case reference and `isolation.json` reference updated.

---

# 05: Container lifecycle, limits and npm cache

**What to build:** Container mode is safe to run repeatedly and concurrently. Interrupted runs leave nothing behind, resource use is bounded, and repeated `npm install` is fast.

**Blocked by:** 02.

**Status:** implemented (not committed)

- [x] One proxy container and one internal network per eval run, shared by all its units; they are torn down when the run ends.
- [x] Every container, network and volume the engine creates carries a run-ID label. Preflight removes containers and networks from earlier runs that are no longer running (Ctrl-C, crash). The engine also cleans up on SIGINT where possible.
- [x] CPU, memory (swap equal to memory) and PID limits plus capability drops are configurable in `isolation.json`, with defaults of 2 CPUs, 4 GB and 1024 PIDs.
- [x] A named volume holds a shared npm cache, mounted read-write into every runner container.
- [x] `--concurrency` still limits how many unit containers run at once.
- [x] Unit tests with the fake `docker` launcher for labels, limits and the cache mount; a test that the leftover sweep targets only labelled resources.
- [x] README updated with lifecycle and limits.

---

# 06: `--keep-workdirs` snapshot and `eval:shell`

**What to build:** After a container run with `--keep-workdirs`, the author can find the kept workspace and reopen it in the same isolated environment to inspect or re-run builds, instead of running agent output on their host.

**Blocked by:** 02.

**Status:** implemented (not committed)

- [x] With `--keep-workdirs` in container mode, the copied-out snapshot (with `.git`, without `node_modules`) stays at the usual path. The console line, case markdown and run record show it as in host mode.
- [x] `npm run eval:shell -- <kept workdir>` starts a runner container from the same image behind the same proxy and allowlist. It copies the snapshot into the workdir and opens an interactive shell there. The container is removed on exit.
- [x] The console and case markdown print the exact `eval:shell` command next to the "workspace kept" line for container runs.
- [x] Calibration's "workspace not kept" hint still works with container-mode snapshots.
- [x] Unit test for the generated `docker` arguments; README section on inspecting kept workspaces.

---

# 07: Official templates cached once per eval run (both modes)

**What to build:** Cases that start from an official template fetch it once per eval run instead of once per unit. This saves time and removes repeated GitHub fetches as a source of flakiness, in both host and container mode.

**Blocked by:** 02.

**Status:** implemented (not committed)

- [x] Each distinct official template used by the planned units is materialized once per eval run using the skill's own materializer. In container mode this happens inside a runner container behind the proxy; in host mode it happens as today.
- [x] Each unit's workspace is seeded by copying from that per-run cache; the git starting commit and diff are unaffected.
- [x] A materialization failure fails the affected units with a clear setup error, without retrying per unit.
- [x] The cache is deleted at the end of the eval run (or kept with `--keep-workdirs`).
- [x] Engine tests with a fake materializer show it is called once per template per eval run in both modes.
- [x] README notes that template fetching is harness setup and is not part of what a run tests.

---

# 08: One Compose file for the container environment

**What to build:** Everything about the containers is described in one readable `docker/compose.yaml` instead of `docker run` flags assembled in code: the runner image build, the egress proxy, the internal and egress networks, hardening, limits and the npm cache volume. The engine only drives Compose (and `docker exec` for work inside a unit). Docker Desktop shows each eval run as one project.

**Blocked by:** 02, 05.

**Status:** implemented (not committed)

- [x] `docker/compose.yaml` defines the `egress-proxy` service (with the image build) and a `runner` service in a `unit` profile, the `sandbox` (internal) and `egress` networks, and the external `iointel-evals-npm-cache` volume.
- [x] One Compose project per eval run (`iointel-evals-<run id>`): `up egress-proxy` at start, one runner per unit by scaling the service up by one (serialized, so concurrent units each get their own container), `docker rm` when the unit is done, and `down --volumes` at the end or on Ctrl-C.
- [x] The image is built with `docker compose build` only when its hash tag is missing; editing compose.yaml doesn't change the tag.
- [x] Resource limits move out of `isolation.json` into compose.yaml, overridable with `EVAL_CPUS`, `EVAL_MEMORY` and `EVAL_PIDS`; `isolation.json` holds only the network allowlists.
- [x] Preflight also checks for Docker Compose v2.
- [x] Unit tests assert the compose commands and project, the variables passed to Compose, and that concurrently opened units get distinct containers. A real-Docker contract test checks the started container's hardening, limits and internal-only network.
- [x] README, `.env.example`, the spec and the Dockerfile comment updated.
