# io-intelligence skill evals

A local eval engine for the [`io-intelligence`](../skills/io-intelligence/SKILL.md) skill. It runs JSON test cases against the **working copy** of the skill, through the agent tools developers actually use, and reports whether the skill:

- **triggers**: loads for prompts that need it, and stays out of prompts that don't;
- **answers correctly**: right packages and APIs, no invented ones;
- **completes tasks**: scaffolds or extends a project that installs, type-checks and builds.

Every result belongs to a **target**, which is an agent tool and a model together (for example `claude-code/claude-sonnet-5-5` or `codex/gpt-5.5`), never a model on its own. The same skill can behave differently in different tools.

Design background: [docs/specs/io-intelligence-eval-engine.md](../docs/specs/io-intelligence-eval-engine.md).

---

## Quick start

```bash
cd evals
npm install
cp .env.example .env          # sets EVAL_SKILL_DIR; Claude keys optional (see below); add OPENAI_API_KEY for Codex
# write cases in evals/cases/<kind>/<id>.json (see "Writing cases")
npm run eval -- --kind trigger --repeat 1   # a quick first run
npm run eval                                # the full suite
npm run eval:approve                        # make the latest run the baseline, then commit baseline.json
npm run eval:calibrate                      # check the judge against human labels (see "Judge calibration")
```

| Key | Needed for |
|---|---|
| `EVAL_WORKDIR_ROOT` | optional: where run workspaces are created (absolute, or relative to `evals/`). Must be outside the repository. Default: the OS temp folder |
| `EVAL_SKILL_DIR` | **required**: the skill under test, a folder holding `SKILL.md` (absolute, or relative to `evals/`), e.g. `../skills/io-intelligence` |
| `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` | optional: `claude-code/*` targets and the judge. Without either, they use your local Claude Code login |
| `OPENAI_API_KEY` | `codex/*` targets |
| `CODEX_PRICE_*` | optional: lets Codex runs count towards cost totals and `--max-cost` |

**Claude without an API key.** The Claude Code targets and the judge both run through the Claude Code CLI (via the Agent SDK). When neither variable is set, the CLI uses whatever Claude Code is logged into on your machine, including a Pro/Max subscription: run `claude` once and log in. `claude setup-token` prints a long-lived `CLAUDE_CODE_OAUTH_TOKEN` for the same login. A key or token in the environment always takes priority over the login. With a subscription:
- reported costs are API-price estimates, not what you pay, so `--max-cost` limits an estimate, not real spend;
- runs count against your subscription's usage limits, so lower `--concurrency` for big suites;
- it's for your own local runs only. Shared or CI setups should use an API key.

**Testing another skill.** Set `EVAL_SKILL_DIR` to its folder. The `name` in its `SKILL.md` frontmatter (or the folder name, without one) becomes the install folder in each workspace and the name a run must load to count as triggered. The CLI prints `Skill under test: <name>` at the start. The cases in `evals/cases` and the comparison with the previous run or `baseline.json` aren't separated per skill, so pick cases written for that skill (`--case`, `--kind`) and don't approve a baseline from another skill's run. Official templates need the skill's `scripts/materialize-template.mjs`, which only `io-intelligence` has; use local templates otherwise.

If credentials that the selected cases need are missing, the run stops before anything starts. On macOS the login lives in the Keychain and isn't checked up front; a missing login shows up as a failed run instead.

---

## How it works

### The big picture

```mermaid
flowchart LR
    subgraph repo["iointel-dev-kit"]
        skill["skills/io-intelligence<br/>(working copy)"]
        cases["evals/cases/*.json"]
        baseline["evals/baseline.json<br/>(committed)"]
    end

    cli["npm run eval<br/>(cli.ts)"] --> engine["EvalEngine<br/>(engine)"]
    cases --> engine
    engine -->|"per run: fresh temp folder<br/>+ copy of the skill"| ws["Workspace manager"]
    skill --> ws
    engine --> cc["Claude Code adapter<br/>(Agent SDK)"]
    engine --> cx["Codex adapter<br/>(Codex SDK)"]
    engine --> judge["Judge<br/>(Claude Opus 5.5 via Agent SDK)"]
    baseline --> engine
    engine --> results["evals/results/&lt;run-id&gt;/<br/>summary.json · transcripts/ · flows/"]
    engine --> console["Console summary"]
```

The engine itself makes no API calls. Everything that talks to the outside world (agent tools, the judge, temp folders, shell commands) is passed to the `EvalEngine` constructor as a dependency (`new EvalEngine(deps).run(options)`). That one seam is what lets the engine be tested with fakes, and it's also where new agent tools plug in.

### One run, step by step

A case runs once per target, repeated `N` times (default 3). Each of those runs is a **run unit**:

```mermaid
sequenceDiagram
    autonumber
    participant E as Engine
    participant W as Workspace manager
    participant A as Adapter (Claude Code / Codex)
    participant C as Checks
    participant J as Judge (Opus 5.5)

    E->>W: prepare(input.template, skill install path, withSkill)
    W-->>E: temp workdir (seeded, skill copied in, git commit of start state)
    E->>A: run(input.prompt, model, workdir, network, limits)
    A-->>E: final message, transcript, flow, skillTriggered, cost, stop reason
    E->>C: agent finished? skill triggered? text / flow checks
    alt task case and checks pass so far
        E->>C: files exist → package.json deps → commands (install, build…)
    end
    E->>W: diff since start (answer and task cases)
    alt output.judge present and all checks passed
        E->>J: grade(rubric items, final message, transcript, diff)
        J-->>E: pass/fail + reason per item
    end
    E->>W: cleanup (unless --keep-workdirs)
    E->>E: write transcript file, record result
```

Checks stop at the first failure, so a run that didn't trigger the skill, or whose build failed, never costs a judge call.

### From runs to a report

```mermaid
flowchart TD
    load["Load and validate all case files<br/>(any invalid file stops the run)"] --> filter["Apply --kind / --case / --target"]
    filter --> expand["Expand: case × target × repeat<br/>(+ skill-removed runs with --without-skill)"]
    expand --> preflight["Preflight: adapters exist, credentials available,<br/>judge available if any case has output.judge"]
    preflight --> pool["Run units in a pool of --concurrency (default 4)<br/>stop starting new ones at --max-cost"]
    pool --> agg["Aggregate per case × target:<br/>pass rate, trigger rate, cost, odd flows"]
    agg --> ref["Load reference: committed baseline.json,<br/>else the previous local run"]
    ref --> cmp["Compare results and flows with the reference"]
    cmp --> out["Write results/&lt;run-id&gt;/ and print the summary"]
```

---

## Case kinds

All cases are JSON files under `evals/cases/` (subfolders are up to you; `cases/<kind>/<id>.json` is the convention). They're validated with Zod when a run starts. A misspelled field, a missing `targets` or an invalid regex stops the run with a message naming the file and field.

### Case shape

Every case has the same three parts: settings at the top level, `input` (what the agent gets) and `output` (what is checked afterwards).

```json
{
  "id": "code-mode-approve-payment",
  "note": "HUMAN_PROMPTS.md row 17 (question: should not change files)",
  "kind": "task",
  "targets": ["claude-code/claude-sonnet-5-5"],
  "input": {
    "prompt": "Can I make Code Mode ask me before it submits a payment?",
    "template": { "local": "io-assist-react-mcp" }
  },
  "output": {
    "deterministic": {
      "flow": {
        "mustRead": ["references/code-mode.md"],
        "mustFetch": ["docs-ai.interop.io"]
      }
    },
    "judge": {
      "rubric": [
        { "assertion": "Uses an asynchronous interceptors.onToolCall to pause submit_payment until it is approved" },
        { "type": "critical", "assertion": "Keeps server-side authorization and validation of submit_payment, beyond the approval prompt" },
        { "type": "report", "assertion": "Shows the payment details in the approval prompt" }
      ],
      "threshold": 1
    }
  }
}
```

**Settings**

| Field | Required | Default | Meaning |
|---|---|---|---|
| `id` | ✅ | | Unique, kebab-case |
| `note` | | | Free text for humans (where the case came from, what it expects). JSON has no comments, so use this instead. Ignored by the engine |
| `kind` | ✅ | | `trigger`, `answer` or `task` |
| `targets` | ✅ | | Where the case runs: `claude-code/<model>`, `codex/<model>` |
| `network` | | `true` | `false` blocks web access, to test the bundled references alone. `{ "allow": ["example.com"] }` adds hosts to the allowlist (enforced in [container runs](#container-isolation); on the host it means `true`) |
| `repeat` | | 3 (or `--repeat`) | Runs per target |
| `passThreshold` | | ⅔ for trigger, 1 otherwise | Fraction of runs that must pass |
| `maxTurns` / `timeoutMs` | | 15 / 3 min (task: 40 / 10 min) | Per-run limits |

**`input`**

| Field | Required | Meaning |
|---|---|---|
| `prompt` | ✅ | The single message sent to the agent |
| `template` | | The project the agent starts in. `{ "official": "<id>" }` fetches an official template with the skill's own `materialize-template.mjs` (needs network access and Git). `{ "local": "<name>" }` copies `evals/templates/<name>`. Omitted: an empty folder |
| `reply` | | What the simulated user answers when the agent asks a question (Claude Code's `AskUserQuestion`). Every question gets this reply as free text, so it can name an option's label or say anything else, e.g. `"Use your recommended defaults."` Omitted: questions come back unanswered, and the agent usually stops to wait. Codex has no question tool, so it ignores this field |

Every run gets a fresh temp folder, seeded from the template, with the skill copied to where the tool discovers it and the starting state committed to a throwaway git repo, so the diff of what the agent changed is exact. The temp folder is named `project-XXXX`, so paths don't say "eval", and is created in `EVAL_WORKDIR_ROOT` (default: the OS temp folder). That folder must be outside the repository, because Node, TypeScript, Prettier, ESLint, npm and Claude Code search parent folders and would pick up `evals/node_modules` and the repo's configs. The repo has no remote and is deleted after the run. The starting commit is `eval: starting state` by `eval <eval@localhost>`. The diff is taken against that commit's hash, not `HEAD`, so changes the agent commits itself still count.

**`output.deterministic`**: checks with no model involved, all optional.

| Field | Kinds | Default | Meaning |
|---|---|---|---|
| `expectSkill` | all | `true` | Whether the skill should load. `false` makes a negative case |
| `flow` | all | | `mustRead` / `mustNotRead` / `mustRun` / `mustFetch` (see [Flow snapshots](#flow-snapshots)). Order doesn't matter: each checks whether the run did it at any point |
| `mustInclude` / `mustNotInclude` | answer | `[]` | Matchers checked against the final message |
| `files` | task | `[]` | Paths that must exist afterwards |
| `packageJson` | task | | `dependencies` / `devDependencies` that must be declared. `"*"` means any version; otherwise the range must match exactly |
| `commands` | task | `[]` | Run in order; the first non-zero exit fails the run |

**`output.judge`**: checks graded by the judge model (answer and task cases only).

| Field | Default | Meaning |
|---|---|---|
| `rubric` | | One item per expectation: `{ "assertion": "...", "type"?: "critical" \| "report" }`. See [Rubric scores](#rubric-scores) |
| `threshold` | `1` | Share of counted items a run must pass |
| `workspaceAccess` | `false` | Also let the judge read the finished workspace (read-only: `Read`, `Grep`, `Glob`, kept inside the workspace) |

The judge sees the final message, the transcript and the **git diff** of everything the agent changed (lockfiles and the skill folder left out).

**The judge's transcript is compacted** (`src/judge/compact-transcript.ts`); the saved transcript file stays complete. It's a numbered log of the agent's messages, thinking, tool calls and tool results, without the SDK's duplicate copies and bookkeeping (about 70% smaller on real runs). Each tool result is capped at its first 4,000 and last 2,000 characters, with a `[… N chars cut …]` marker. If the log is still over 1,000,000 characters, the oldest entries are cut further first, so the end of the run stays intact, and the case gets a "judge transcript trimmed" note. Every graded run saves exactly what the judge was sent to `judge/<case>__<target>__<n>.md`, also when the judge fails.

**`workspaceAccess`.** The diff only shows what changed, so it can't settle lines about code the agent left alone ("leaves the server-side validation intact"), things that must appear "exactly once", or what an installed package's types declare. With `workspaceAccess: true` the judge can look those up in the workspace, which is still on disk while it grades. The diff stays the main evidence of what the agent did. Grading takes more turns, so it costs more and varies a little more between runs: turn it on only for cases whose rubric needs it. See [docs/judge-governance.md](docs/judge-governance.md).

**Matchers.** Anywhere a check takes text, a plain string is a case-sensitive substring, and `/pattern/flags` is a regex. The `g` and `y` flags are ignored.

### `trigger`: does the skill load?

```json
{
  "id": "mcp-web-tool-trigger",
  "kind": "trigger",
  "targets": ["claude-code/claude-sonnet-5-5", "codex/gpt-5.5"],
  "input": { "prompt": "I want io.Assist to call a function in my io.Connect browser app. How?" }
}
```

```json
{
  "id": "unrelated-python",
  "note": "Negative case: must NOT load the skill",
  "kind": "trigger",
  "targets": ["claude-code/claude-sonnet-5-5"],
  "input": { "prompt": "Write a Python function that reverses a string." },
  "output": { "deterministic": { "expectSkill": false } }
}
```

A run passes when the skill triggered (or didn't) as expected. The case passes at **≥ 2 of 3** runs by default, because triggering naturally varies from run to run.

**Acting on trigger results.** Whether the skill loads is decided by the `description` in its `SKILL.md` frontmatter, so that is where most trigger fixes go:

| Signal | What you see | Fix |
|---|---|---|
| Under-triggering | Positive cases fail; `trigger` below threshold; paraphrased prompts miss while literal ones hit | Add the words users actually type to the description: package names, product names, the task ("scaffold", "diagnose") |
| Over-triggering | Negative cases (`expectSkill: false`) fail; the skill loads for general coding prompts | Narrow the description to io.Connect / io.Intelligence work, and say what it is not for |
| Unstable | Triggers on some repeats only; `odd flow` in the notes | Usually a description that only half-matches the prompt; treat it as under-triggering, then rerun with more repeats |
| Triggers but fails | `trigger` 100%, answer or task checks fail | Not a description problem: fix the skill's instructions or references |

Add a paraphrase of every prompt that failed as a new positive case, and a near-miss prompt (similar words, different product) as a new negative case, before changing the description, so the fix is measured in both directions. A Codex trigger means the agent read `SKILL.md` (see [Targets and adapters](#targets-and-adapters)), so compare trigger rates within one tool.

### `answer`: is the answer right?

```json
{
  "id": "mcp-web-for-browser-apps",
  "kind": "answer",
  "targets": ["claude-code/claude-sonnet-5-5"],
  "input": {
    "prompt": "Which package exposes MCP tools from an io.Connect browser app to io.Assist?"
  },
  "output": {
    "deterministic": {
      "mustInclude": ["@interopio/mcp-web"],
      "mustNotInclude": ["/@interopio\\/mcp-(server|browser)/"]
    },
    "judge": {
      "rubric": [
        { "assertion": "Recommends @interopio/mcp-web for a browser app" },
        { "assertion": "Explains that io.Assist discovers the registered tools" },
        { "assertion": "Does not invent APIs" },
        { "type": "report", "assertion": "Mentions the Angular variant" }
      ]
    }
  }
}
```

`mustNotInclude` here catches invented package names.

The checks run in this order, and the run fails at the first one that fails:
1. **Agent finished:** no error, no turn limit, no timeout.
2. **Skill triggered:** answer and task cases also expect the skill to load, so a right answer from the model's prior knowledge alone doesn't count.
3. **`mustInclude` / `mustNotInclude` and `flow`:** checked against the final message and the run's flow. Free, and reliable for package names.
4. **`judge`:** the judge marks each rubric item pass or fail, with a one-line reason. See [Rubric scores](#rubric-scores).

**Every** run must pass for the case to pass.

### `task`: does the result build?

```json
{
  "id": "add-mcp-tool-react",
  "kind": "task",
  "targets": ["claude-code/claude-sonnet-5-5"],
  "input": {
    "prompt": "Add an MCP tool \"getPortfolio\" to this app so io.Assist can call it.",
    "template": { "official": "io-assist-react-packaged" }
  },
  "output": {
    "deterministic": {
      "files": ["src/mcp/tools.ts"],
      "packageJson": { "dependencies": { "@interopio/mcp-web": "*" } },
      "commands": ["npm install", "npx tsc --noEmit", "npm run build"]
    },
    "judge": {
      "rubric": [
        { "assertion": "Registers the tool when the app starts" },
        { "assertion": "Uses the existing io.Connect client instead of creating a new one" }
      ]
    }
  }
}
```

The checks run in this order: agent finished → skill triggered → flow → files → `package.json` → commands (stopping at the first non-zero exit, and keeping the end of its output) → judge. Every run must pass.

Template build commands differ: React uses `tsc -b && vite build`, Angular packaged uses `ng build`, Angular editable has its own script, and the vanilla template has no build step. List the right `commands` for each starting point.

---

## Targets and adapters

```mermaid
classDiagram
    class Adapter {
        <<Evals.Agent.Adapter>>
        +tool: string
        +skillsDir: string
        +checkReady() string | undefined
        +run(RunInput) Promise~RunResult~
    }
    class ClaudeCodeAdapter {
        <<singleton>>
        +tool = "claude-code"
        +skillsDir = ".claude/skills"
        +getInstance()$
    }
    class CodexAdapter {
        <<singleton>>
        +tool = "codex"
        +skillsDir = ".agents/skills"
        +getInstance()$
        +estimateCost(usage)$
    }
    Adapter <|.. ClaudeCodeAdapter
    Adapter <|.. CodexAdapter
```

| | Claude Code | Codex |
|---|---|---|
| Runs through | `@anthropic-ai/claude-agent-sdk` | `@openai/codex-sdk` |
| Skill installed at | `.claude/skills/<skill name>` | `.agents/skills/<skill name>` |
| Isolation | Loads only project settings from the temp folder: no user skills, plugins, `CLAUDE.md` or MCP servers | Runs with an empty, temporary home folder, so no user config or skills |
| Containment (host) | A permission guard (`canUseTool`) rejects file access and commands that point outside the workdir | Codex's own `workspace-write` sandbox |
| Containment (`--isolation container`) | The container; the guard is off. The SDK starts `claude` in the container (`spawnClaudeCodeProcess`) | The container; `codex exec` runs there with `danger-full-access` |
| Trigger detected by | A `Skill` tool call naming the skill under test | Any command that reads `<skill>/SKILL.md` (Codex has no explicit skill event) |
| `network: false` | Removes `WebFetch`/`WebSearch` and blocks `curl`, `wget`, `iwr`, `git clone/fetch/pull` | Disables network access and web search |
| Turn limit | Enforced | Not available in Codex; only the timeout applies |
| Credentials | `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, or the local Claude Code login (`claude-auth.ts`) | `OPENAI_API_KEY` |
| Cost | Reported by the SDK (an API-price estimate) | Calculated from token usage × `CODEX_PRICE_*`; otherwise "unknown" |
| Default model | `claude-sonnet-5-5` | Codex's own default |

Each run records how triggering was detected, so a Codex trigger rate isn't mistaken for the same kind of signal as Claude's.

> On the host, the Claude Code guard catches mistakes, not attacks. It's a heuristic over tool inputs, not an OS sandbox. For a real boundary, run with `--isolation container`.

---

## Container isolation

`npm run eval -- --isolation container` runs every unit in its own fresh Docker container instead of a temp folder on your machine. It's opt-in: `host` stays the default until container mode is proven. It needs Docker Desktop (Windows, macOS) or Docker Engine with the Compose plugin (Linux CI).

The whole container environment is one file, [`docker/compose.yaml`](docker/compose.yaml): the runner image build, the egress proxy, the networks, the hardening, the limits and the npm cache. `isolation.json` holds only the network allowlists. The engine runs Compose for you, so you don't run it by hand. Each eval run is one Compose project, `iointel-evals-<run id>`, and Docker Desktop shows it as one group: the `egress-proxy` container plus a `runner-<n>` container for each unit running right now.

```mermaid
flowchart LR
    subgraph host["Your machine"]
        engine["EvalEngine<br/>(SDKs, judge, reports)"]
        snap["project-XXXX/work<br/>copy of the workdir"]
    end
    subgraph docker["Compose project iointel-evals-&lt;run&gt;: one internal network"]
        unit1["runner container<br/>(one per unit)"]
        unit2["runner container"]
        proxy["egress proxy<br/>allowlist per container"]
    end
    engine -->|"docker exec claude / codex,<br/>check commands"| unit1
    unit1 -->|"tar copy, without node_modules"| snap
    unit1 & unit2 -->|"HTTPS_PROXY"| proxy
    proxy -->|"allowed hosts only"| internet(("internet"))
```

**What runs where.** Each unit gets a fresh container from the runner image. Inside it:

- template setup;
- the git starting commit;
- the agent;
- the case's `commands`;
- the diff.

The SDKs stay on your machine and start the agent's CLI inside the container through `docker exec`. When the unit finishes, the workdir is copied out (without `node_modules`) to the usual `project-XXXX/work` folder. The judge reads that copy, and so does `--keep-workdirs`. Then the container is removed.

**Hardening.** Each runner container:

- runs as the non-root `node` user, with `--cap-drop ALL` and `no-new-privileges`;
- has a read-only root, with a writable home (a volume removed along with the container) and `/tmp`;
- has CPU, memory and PID limits: 2 CPUs, 4 GB (no swap) and 1024 processes by default. Set `EVAL_CPUS`, `EVAL_MEMORY` (Docker syntax, e.g. `6g`) or `EVAL_PIDS` in `evals/.env` to change them;
- doesn't see your files, `~/.claude` or your environment.

Only credentials are passed in, by name, and so are the settings the SDK adds. Your host's own environment is never forwarded.

**Network.** Containers sit on an internal Docker network whose only way out is the run's egress proxy, so tools that ignore proxy settings simply can't connect. The proxy allows hosts from `isolation.json` according to the case's `network` setting:

| `network` | Allowed hosts |
|---|---|
| `true` (default) | `network.always` + `network.allow` |
| `false` | `network.always` only (the model APIs and the npm registry) |
| `{ "allow": ["example.com"] }` | `network.always` + `network.allow` + the case's hosts |

There's no fully open setting. A blocked request fails at once with a 403 from the proxy. Every request is logged, and each run's hosts appear in the case report and `summary.json` (`network`). Hosts the proxy blocked are also printed in the progress lines. `mustFetch` still comes from the transcript, so flow results mean the same in both modes.

**`isolation.json`**

| Field | Meaning |
|---|---|
| `network.always` | Hosts every run may reach, `network: false` included |
| `network.allow` | Extra hosts for `network: true` and `{ allow }` cases |

Hosts are exact names (`github.com`) or subdomain wildcards (`*.example.com`, which doesn't match `example.com` itself).

**Credentials.**

- **Codex** needs `OPENAI_API_KEY`, as on the host.
- **Claude Code** uses `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, which still uses your subscription) or `ANTHROPIC_API_KEY` from `evals/.env`.
- **Fallback:** without either, your Claude Code login file is copied into each container. That's a stopgap. The copied login may refresh inside the container and leave the host copy stale.
- **macOS:** the login is in the Keychain, so a token is required there. Env-var credentials are the intended end state.

The agent can read its own credential inside the container.

**The runner image.** `evals/docker/Dockerfile` is built locally the first time (with `docker compose build`) and tagged `iointel-evals-runner:<hash>`. It contains Node 24, git and the egress proxy, plus the Claude Code and Codex CLIs at the versions the installed SDKs expect. Changing the Dockerfile or the proxy, or upgrading an SDK, changes the hash and triggers a rebuild. Editing `compose.yaml` doesn't. There's no registry.

**Lifecycle.**

- Each eval run brings up its Compose project: the internal network, the egress network and the proxy container.
- Each unit adds one container by scaling the `runner` service up by one. It is removed when the unit is done, so `runner-<n>` numbers keep growing during a run.
- At the end, `docker compose down` removes the project.
- `--concurrency` limits how many runner containers run at once.
- A named volume, `iointel-evals-npm-cache`, shares npm's cache across runs to speed up `npm install`. `down` leaves it alone.
- Everything is labelled `iointel-evals.run=<id>`. Ctrl-C brings the project down, and the next run's preflight removes anything left by a run whose process is gone.

**Inspecting a kept workspace.** With `--keep-workdirs`, the report and the progress line print a command like `npm run eval:shell -- "<kept folder>"`. It copies the kept files into a fresh runner container behind the same proxy and opens `bash` there. Run `npm install` first, because `node_modules` isn't kept. The container goes away when you exit, and your kept folder isn't changed.

**Baselines.** Host and container results are never compared with each other. A run's `isolation` is recorded in `summary.json`. A container run passes over a host `baseline.json` (and the reverse), and falls back to the previous run of the same isolation. Approving a container run writes `"isolation": "container"` into `baseline.json`.

---

## Flow snapshots

Pass or fail tells you **what** happened. A flow snapshot tells you **how**: the ordered key steps the agent took, recorded for every run in the same format for every tool.

```mermaid
flowchart LR
    raw["Raw transcript<br/>(SDK messages / Codex items)"] --> ext["Tool-specific extractor<br/>claude-flow.ts / codex-flow.ts"]
    ext --> norm["Normalize<br/>• paths relative to the workdir<br/>• skill folder → &lt;skill&gt;<br/>• no temp names, timestamps, wording<br/>• minor steps (ls, grep) dropped"]
    norm --> snap["Flow snapshot"]
    snap --> odd["Among repeats:<br/>flag odd runs"]
    snap --> diff["Against the baseline:<br/>steps added / removed"]
    snap --> checks["Optional flow checks:<br/>mustRead / mustNotRead / mustRun / mustFetch"]
```

A snapshot looks like this:

```
1. skill-loaded io-intelligence (via skill-tool)
2. read <skill>/references/core.md
3. read <skill>/references/mcp-integration.md
4. fetch https://docs-ai.interop.io/llms.txt
5. script materialize-template --template io-assist-react-packaged --target app
6. write src/mcp/tools.ts
7. command npm run build → exit 1
8. command npm run build → exit 0
outcome: done · 23 turns · $0.41
```

Two runs that took the same route produce **identical** snapshots, whatever temp folder they ran in, so differences are meaningful:

- **Odd runs:** repeats are grouped by identical snapshots, and runs outside the largest group are flagged. For example, if two runs read `mcp-integration.md` and the third read `custom-ai-web.md`, the third is flagged, even when all three passed. Each odd run is compared with the usual flow step by step, and the report says what's odd: `missing: read <skill>/references/mcp-integration.md`, `extra: read <skill>/references/custom-ai-web.md`. Steps in a different order show as one missing and one extra; a command with a different exit code shows the same way.
- **Baseline flow changes:** the case's usual flow is compared with the approved one, e.g. "no longer reads `core.md`" or "a build retry appeared".
- **Flow checks:** once you've found a corner case, lock it in. A violated check fails the run:

  ```json
  "flow": {
    "mustRead": ["<skill>/references/core.md", "/mcp-integration\\.md$/"],
    "mustNotRead": ["custom-ai-web.md"],
    "mustRun": ["/^npm (i|install)\\b/", "materialize-template --template io-assist-react-packaged"],
    "mustFetch": ["docs-ai.interop.io"]
  }
  ```

  `mustFetch` matches a fetched URL or web search, or a download command (curl, wget, iwr…).

Odd runs and flow changes are **reported only** and never fail a case. Flows vary between runs for legitimate reasons, so only explicit flow checks fail runs.

---

## Baseline and comparison

```mermaid
flowchart LR
    run1["npm run eval"] --> r1["results/run-A"]
    r1 -->|"npm run eval:approve"| bl["baseline.json<br/>results + approved flows"]
    bl -->|commit| git[("git")]
    run2["npm run eval<br/>(after a skill edit)"] --> r2["results/run-B"]
    bl --> cmp{"compare"}
    r2 --> cmp
    cmp --> report["REGRESSED / IMPROVED / NEW / REMOVED<br/>pass and trigger rate changes<br/>flow changes"]
```

- Each run is compared with the **committed `baseline.json`**. Without one, it's compared with the previous local run.
- `npm run eval:approve` promotes the latest run (or `-- --run <id>`) to the baseline. Commit `baseline.json` to share it with the team. Moving the baseline is a deliberate step that shows up for review.
- **Filtered runs** (`--case`, `--kind`, `--target`) only cover part of the suite. They don't report the cases they skipped as "removed", and approving one **merges** into the baseline instead of replacing it.

### Rubric scores

The judge grades every rubric line pass or fail. Each graded run also gets a **rubric score**: the share of its lines that passed, from 0 to 1. A run that passed 3 of 4 lines scores 75%.

- **Threshold:** a run passes the judge step when its score reaches `output.judge.threshold`. It defaults to `1`, meaning every rubric item must pass. Use a lower value, e.g. `0.75`, when one miss shouldn't fail the run. Small rounding is allowed, so `0.6667` accepts 2 of 3.
- **Line types:** each rubric item is `{ "assertion": "...", "type"?: ... }`. The judge only ever sees the assertion, so every type is graded the same way; the type decides how the verdict counts:

  | `type` | Counted in the score | Failing it |
  |---|---|---|
  | *(none)* | yes | lowers the score; the run fails only if the score drops below the threshold |
  | `"critical"` | yes | **fails the run whatever the score**. For lines that must never be averaged away, like "fails closed" |
  | `"report"` | no | never affects the run. For lines you're still tuning; a case with a failed one gets a "report lines failed" note |

  A run that fails a critical line gets a "critical line failed" note, which explains a failure when the score alone looks fine. Reports mark the lines `[critical]` and `[report]`.
- **Per case:** the console's `rubric` column shows the mean score over the graded runs and how many were graded, e.g. `83% (3)`. Runs that failed a deterministic check never reach the judge, so they don't count. `-` means no run was graded.
- **Compared with the baseline:** score changes are listed with the other comparison changes ("rubric 50% → 100%"), but on their own they never mark a case regressed or improved.

### Judge calibration

The rubric score is only as good as the judge. **Calibration** measures it: a person labels every rubric line of a few finished runs pass or fail, without looking at the judge's verdict, and `npm run eval:calibrate` counts where they disagree. It reports agreement, the **false-pass rate** (the judge passed what a person failed) and the false-fail rate, each with a 95% range, plus Cohen's κ (agreement beyond chance) and the worst lines. A PASS needs the whole range to meet each target, so a small set reports INCOMPLETE rather than a lucky PASS.

```
evals/calibration/<case-id>/<results-run-id>/   (committed)
├── reports/
│   └── calibration-<time>.md   one per eval:calibrate that scored this folder
└── <target>__<n>/              one item: run n of the case on that target
    ├── evidence.json   what the judge grades, frozen from the run
    ├── evidence.md     the same as the judge reads it, to label from (generated)
    ├── labels.json     your verdict per line: pass true/false, and the evidence
    ├── verdicts.json   the judge's verdicts from the run (left out of seeded items)
    └── workspace/      the run's files minus node_modules, for workspaceAccess cases
```

The labels never reach the judge. They test it, so we know which lines it can grade alone. Without `--replay` the comparison uses the verdicts recorded in the run and costs nothing. With `--replay N` the current judge grades each item N times, which tests a judge change and finds lines that flip. The console shows the result over all items (the gate), and each `<case-id>/<results-run-id>/` folder gets its own report in `reports/`, scored over just its items.

The whole process, from seeding near-misses to deciding what to do with each disagreement, is in [docs/judge-governance.md §5.1](docs/judge-governance.md).

---

## Pass rules

| | Run passes when | Case passes when |
|---|---|---|
| `trigger` | Agent finished, and the skill triggered exactly as `expectSkill` says, plus any flow checks | ≥ ⅔ of runs pass (`passThreshold` overrides) |
| `answer` | Agent finished, skill triggered, text checks pass, flow checks pass, rubric score ≥ `output.judge.threshold` (default: every item) | **every** run passes |
| `task` | Agent finished, skill triggered, files, deps, commands and flow checks pass, rubric score ≥ `output.judge.threshold` (default: every item) | **every** run passes |

- If every run of a case was skipped by the cost cap, the case shows as `SKIPPED`, not failed.
- A judge error (refusal, API failure or unparseable verdict) fails that run but keeps the agent's transcript and cost.
- The process exits **0** whenever the run completed, whatever the results; reporting is all it does for now. It exits **1** only when a run can't start: invalid cases, missing credentials, or a bad flag. `eval:calibrate` is the exception: it exits **1** when the judge misses a calibration target.

---

## Command reference

```
npm run eval -- [options]
  --kind trigger|answer|task   only cases of this kind
  --case ID                    only this case
  --target ID                  a target ("claude-code/claude-sonnet-5-5") or a whole tool ("codex")
  --repeat N                   runs per case (default 3; a case's own repeat wins)
  --concurrency N              runs at once (default 4)
  --max-cost USD               stop starting new runs once this much has been spent
  --without-skill              also run every case WITHOUT the skill, to show what it adds
  --keep-workdirs              keep temp workspaces for debugging
  --isolation host|container   where runs happen (default host); see "Container isolation"

npm run eval:approve -- [--run ID]   promote the latest (or given) run to baseline.json
npm run eval:shell -- DIR            open a kept container workspace in a fresh runner container
npm run eval:calibrate -- add --case ID [--run ID] [--target ID] [--number N]
                                     freeze a run's graded runs as calibration items to label
npm run eval:calibrate -- [--item TEXT] [--replay N]
                                     compare the judge with the labels; --replay re-grades with
                                     the current judge N times (costs judge calls); exits 1 below target
npm test                             engine tests (no network, no keys, no cost)
npm run test:contract                real adapters and judge (needs credentials; costs money or subscription usage),
                                     and container isolation against real Docker (skipped when Docker isn't running)
npm run typecheck                    tsc, plus a separate check of shared/contracts.d.ts
npm run format                       prettier
```

**`--without-skill`** reruns every unit with the skill removed and reports the difference next to each case ("without skill: pass 20%, turns 14 vs 6, failed cmds 3 vs 0", the skill-removed side first). It answers "does the skill actually help, or did the model already know this?". A skill can help even when both sides pass: fewer turns, fewer failed commands (wrong package names, broken installs) and lower cost mean the agent got there more directly. Each case's `effort` in `summary.json` holds these means for both sides. Failed commands are the agent's own shell commands that exited non-zero, not the case's `commands` checks. Turns are counted differently per tool (Codex counts tool calls), so compare effort within one target only. Runs without the skill never affect pass or fail. In those runs, flow checks that point at the skill's own files (a `mustRead` or `mustNotRead` that matches a file in the skill folder, a `mustRun` that names one of its scripts) are skipped, marked ➖ in the report and `skipped: true` in `summary.json`, because a run without the skill could never satisfy them. Every other check still runs, `mustFetch` included, so both sides are judged on the same outcome.

### What a run writes

```
evals/results/<run-id>/            (gitignored)
├── summary.json                   the run at a glance (Evals.Summary.File, see below)
├── transcripts/
│   └── <case>__<target>__<n>.json final message, flow, diff and raw transcript per run
├── judge/
│   └── <case>__<target>__<n>.md   exactly what the judge was sent for a graded run: system prompt,
│                                  prompt (rubric, final message, diff, compact transcript), tools
├── flows/
│   └── <case>.md                  every run and target side by side, odd runs and changes highlighted
└── reports/
    └── <case>.md                  everything per case: prompt, then per run the result, checks,
                                   judge verdicts and reasons, flow, final message and diff
```

**`summary.json`** reads top-down, from the whole run to single runs:

```jsonc
{
  "version": 2,
  "run":    { "id", "startedAt", "finishedAt", "durationSec", "options", "comparedTo", "resultsPath" },
  "totals": { "verdict": "fail", "cases": { "passed", "failed", "skipped" }, "runs": { "ran", "passed", "failed", "withoutSkill", "skipped" },
              "cost": { "usd", "incomplete", "byTarget" } },
  "cases": [{
    "id", "kind", "target", "verdict": "pass" | "fail" | "skipped",
    "prompt", "reply",                                  // reply only when the case sets input.reply
    "scores": { "pass", "trigger", "rubric" },        // shares 0..1, null when not measured
    "passThreshold",                                   // share of runs that must pass
    "rubricThreshold",                                 // share of rubric lines a run must pass; null without a rubric
    "ran", "skipped", "network", "costUsd",
    "change": { "status": "regressed", "before": { "pass", "trigger", "rubric" }, "flow": { "added": 17, "removed": 4 } },  // step counts; steps in flows/<case>.md
    "oddRuns": [2],                                      // 1-based run numbers
    "oddFlows": [{ "run": 2, "added": [], "removed": ["read <skill>/references/mcp-integration.md"] }],  // odd runs only: steps vs the usual flow
    "effort": { "turns", "failedCommands", "costUsd" },  // means per run; null when no run reported it
    "files": { "report": "reports/<case>.md", "flow": "flows/<case>.md" },
    "runs": [{
      "run": 1, "verdict", "stopReason", "turns", "costUsd",
      "trigger": { "triggered", "via" },
      "checks": { "passed", "failed", "results": [{ "name", "pass", "detail" }] },
      "judge":  { "score", "results": [{ "criterion", "pass", "reason", "type" }] },   // type only for critical and report lines
      "files":  { "transcript", "workdir" },
      "flow":   [ /* steps, always last */ ]
    }],
    "withoutSkill": { "ran", "scores": { "pass", "trigger" }, "effort": { … }, "runs": [] }   // --without-skill only
  }],
  "removed": [{ "id", "target", "before": { "pass", "trigger", "rubric" } }]   // in the reference, not in this run
}
```

**`totals.cases` counts cases and `totals.runs` counts runs.** A case repeated 3 times with 2 passing runs shows as 1 failed case (task and answer cases need every run to pass) and as `runs: { ran: 3, passed: 2, failed: 1 }`. `passed` and `failed` count the with-skill runs. With `--without-skill`, the skill-removed runs are counted in `withoutSkill`, so `ran = passed + failed + withoutSkill`. Costs are rounded to 4 decimals and scores to 3. `change` is absent when there is nothing to compare with. Runs saved before this format (no `version`) are still read when they are the comparison reference.

**Start with `reports/<case>.md`** to see what happened in a case. It links each run to its transcript file for the raw events, and graded runs to their `judge/` file ("What the judge saw"). Diffs over 20,000 characters are cut in the report; the transcript has the full diff.

The console summary:

```
case                      target                         kind     result  pass      trigger  rubric    cost   notes
mcp-web-tool-trigger      claude-code/claude-sonnet-5-5  trigger  PASS    100% (3)  100%     -         $0.21
mcp-web-tool-trigger      codex/gpt-5.5                  trigger  FAIL    33% (3)   33%      -         $0.15  odd flow, regressed
mcp-web-for-browser-apps  claude-code/claude-sonnet-5-5  answer   FAIL    67% (3)   100%     89% (3)   $0.62

Cases: 1 passed, 2 failed · runs: 6 passed, 3 failed, 0 skipped · cost: $0.98
Comparison against committed baseline (2026-11-02T10-00-00-000Z):
  REGRESSED mcp-web-tool-trigger [codex/gpt-5.5] pass 100% → 33%, trigger 100% → 33%
Odd flows among repeats (see flows/<case>.md):
  mcp-web-tool-trigger [codex/gpt-5.5] run 2: missing skill-loaded io-intelligence (via skill-md-read); missing read <skill>/references/mcp-integration.md
```

---

## Code layout

```
evals/
├── cases/                    your JSON cases
├── templates/                local starting projects (input.template.local)
├── baseline.json             approved reference (committed, once you approve a run)
├── isolation.json            network allowlists for --isolation container
├── docker/                   compose.yaml (the container environment), the runner Dockerfile and the egress proxy (proxy.mjs)
├── calibration/              judge calibration items: frozen runs with human labels (committed)
├── src/
│   ├── cli.ts                argument parsing, wires real adapters/judge/workspace into an EvalEngine
│   ├── shared/
│   │   ├── contracts.d.ts    the Evals namespace: every type shared between modules
│   │   └── types.ts          every other type (used by one module)
│   ├── engine/
│   │   ├── index.ts          public entry: EvalEngine, EvalSetupError, Evals
│   │   ├── eval-engine.ts    EvalEngine.run(): plan → preflight → run units → aggregate → compare → write
│   │   ├── planning.ts       load + filter cases, expand into run units (targets × repeats)
│   │   ├── preflight.ts      fail fast when an adapter or the judge isn't ready
│   │   ├── unit-runner.ts    UnitRunner: one unit in its own workspace (agent → checks → judge → record)
│   │   ├── run-checks.ts     the deterministic checks of one run, in order
│   │   ├── grading.ts        rubric lookup and the judge call
│   │   ├── records.ts        the RunRecord for a completed, failed or skipped run
│   │   ├── aggregate.ts      run records → one CaseReport per case and target
│   │   ├── run-report.ts     assembles the RunReport (options echo, totals)
│   │   ├── results-writer.ts ResultsWriter: transcripts/, judge/, summary.json, flows/, reports/
│   │   ├── pool.ts           bounded-concurrency pool
│   │   ├── defaults.ts       repeat, concurrency, thresholds, turn and time limits
│   │   └── errors.ts         EvalSetupError
│   ├── cases/                schema.ts (Zod, checked against Evals.Cases at compile time), loader.ts
│   ├── adapters/             claude-code.ts, claude-auth.ts, claude-guard.ts, codex.ts
│   ├── flow/                 normalize.ts, claude-flow.ts, codex-flow.ts, compare.ts
│   ├── checks/               matcher.ts, checks.ts, command-runner.ts
│   ├── judge/                anthropic-judge.ts (Opus 5.5 through the Agent SDK; read-only workspace tools with workspaceAccess), compact-transcript.ts, judge-error.ts
│   ├── workspace/            workspace.ts (seeds a box: template, skill, git start state, diff; caches official templates per run)
│   ├── sandbox/              host-sandbox.ts and container-sandbox.ts (where runs happen), docker-cli.ts, runner-image.ts, isolation-config.ts, credentials.ts
│   ├── calibration/          store.ts, add-items.ts (freeze runs), calibrate.ts (recorded or replayed), score.ts, evidence-markdown.ts, calibration-report.ts
│   └── report/               summary-file.ts, baseline.ts, console.ts, flow-markdown.ts, case-markdown.ts, judge-input-markdown.ts
└── test/
    ├── engine-*.test.ts      engine behaviour through EvalEngine.run with fake adapters and judge
    ├── *-flow.test.ts        transcript → flow extraction per tool
    ├── claude-guard.test.ts  containment rules
    └── contract/             opt-in tests against the real tools and judge
```

### Contracts and types

```mermaid
flowchart TB
    subgraph contracts["shared/contracts.d.ts · namespace Evals"]
        direction LR
        Flow ~~~ Agent ~~~ Judge ~~~ Workspace ~~~ Commands ~~~ Sandbox
        Cases ~~~ Checks ~~~ Engine ~~~ Report ~~~ Baseline
    end
    types["shared/types.ts<br/>module-only types"]
    modules["src/**/*.ts"] -->|"import type { Evals }"| contracts
    modules -->|"import type { … }"| types
    schema["cases/schema.ts"] -.->|"compile-time: Zod output ≡ Evals.Cases.Case"| contracts
```

- **Every** type shared between modules is in the `Evals` namespace. Every other type is in `shared/types.ts`. No other file declares types.
- `contracts.d.ts` has no JavaScript behind it. Always import it with `import type`; `verbatimModuleSyntax` rejects anything else.
- `npm run typecheck` checks `contracts.d.ts` on its own (`tsconfig.contracts.json`), because the main config's `skipLibCheck` would otherwise skip it.
- The case schema and `Evals.Cases.Case` must match exactly, including optional fields, or the code doesn't compile.

### Design conventions

- **Singletons:** `ClaudeCodeAdapter`, `CodexAdapter` and `AnthropicJudge` hold no per-run state, so they have a private constructor and `getInstance()`. `GitWorkspaceManager` isn't a singleton: each instance is bound to a skill folder and a local templates folder.
- **Explicit visibility:** every class member is `public`, `private` or `readonly`. Stateless helpers inside classes are `private static`. In plain modules, "private" means not exported.
- **Immutable data:** contracts are `readonly` throughout, including the arrays.

---

## Testing the engine

```mermaid
flowchart LR
    subgraph unit["npm test (free, offline)"]
        fakes["Fake adapter + fake judge"] --> seam["EvalEngine.run"]
        seam --> fs["Real temp folders,<br/>real git, real commands"]
        ext["Extractor tests<br/>(sample transcripts)"]
        guard["Guard tests"]
    end
    subgraph contract["npm run test:contract (credentials, costs money)"]
        real["Real Claude Code / Codex / judge"] --> rec["Records transcripts to<br/>test/fixtures/transcripts/"]
    end
```

- Engine tests go **only through `EvalEngine.run`** (via the `runEval` helper in `test/helpers.ts`) and check the report and the files it writes. They never check internal functions.
- The extractor tests use hand-built sample transcripts. The first `npm run test:contract` saves real ones to `test/fixtures/transcripts/`, which should then become the test data.
- Contract tests skip themselves when their credentials are missing.

---

## Adding a new agent tool

1. Implement `Evals.Agent.Adapter`: `tool`, `skillInstallPath` (where that tool discovers skills), `checkReady()` and `run()`.
2. Write a flow extractor for its transcript format that produces `Evals.Flow.Step`s with the shared normalizer, plus tests against sample transcripts.
3. Register it in `cli.ts` under its tool name. Cases then use `<tool>/<model>` targets.
4. Add it to `test/contract/adapters.test.ts`.

Candidates that support skills: OpenCode (`.claude/skills` and `.agents/skills`, a native `skill` tool, any model), GitHub Copilot CLI, Gemini CLI and Goose. Cursor CLI's headless mode doesn't load skills yet.

---

## Known limitations

- **Not yet verified against real models.** The engine is tested with fakes, but the extractors and containment are only checked for real by `npm run test:contract`.
- **Runtime behaviour isn't tested.** Task cases stop at "it builds". Checking the app inside io.Connect is out of scope (templates also ship with an empty `AGENT_SERVER_URL`).
- **Single-turn only.** The agent can ask questions, but nobody answers them. Write prompts with enough context.
- **Network-dependent cases** depend on docs-ai.interop.io and GitHub being reachable. Check the transcript before treating a network-shaped failure as a skill regression.
- **Codex:** no turn limit, cost needs `CODEX_PRICE_*`, and triggering is inferred from reading `SKILL.md`.
- **On the host, `network: false`** doesn't block `npm install`. In a container it's enforced by the proxy (`npm install` still works: the registry is in `network.always`).
- **Server-side web search bypasses the proxy.** Claude's `WebSearch` and Codex's `web_search` run on the model provider's servers, so in a container the allowlist doesn't limit them (`network: false` still turns them off). `WebFetch` and every command go through the proxy.
- **Container mode on Windows and macOS** runs Linux containers inside Docker Desktop's VM, so tools in the container are the Linux builds. A case whose commands only work on Windows won't pass there.
