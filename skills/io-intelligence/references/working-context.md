# Working Context

## Use this reference when

Use when applications or assistants need live business context from io.Connect global contexts, workspaces, channels, or application instances.

## Desired outcome

Define a schema whose source locations and paths match real io.Connect data, then expose the resulting context through the appropriate standalone, AI Web, io.Assist, or MCP integration.

## Choose the integration path

### Standalone

Create Working Context directly when application code needs `get()` and `onChanged()` for context-aware behavior without MCP.

### AI Web or io.Assist

Provide the Working Context factory and schema through AI Web configuration. io.Assist forwards this through its underlying AI Web static config.

### MCP Core

Configure Working Context in the io.Intelligence MCP server to expose the built-in `io_connect_get_working_context` tool. This integration is specific to io.Intelligence MCP. The tool is not registered when the connecting client declares an `experimental.workingContext` capability, which lets that client handle context itself instead of going through the tool.

## Match each source location to its tracker

Each source location is backed by its own tracker with its own prerequisites. Most failures here are silent: an info or warning log only, no thrown error, and no change to `get()`/`onChanged()` for unrelated properties. Verify these before assuming a schema or path is wrong.

| Source | Reactivity | Prerequisite |
| --- | --- | --- |
| Global | Live for as long as the context exists | None; uses the core Contexts API |
| Channel | Live | `my` requires this window to have joined a channel; a named channel needs no prior join |
| Workspace | Live once active | Requires the Workspaces API registered as a library on the io.Connect connection, plus a target-specific environment match |
| Application instance | One-time snapshot only | Only an instance that starts after Working Context initializes is captured |

### Global context

The first named context where the path resolves wins. Listing several `names` that define the same path can silently resolve to the unexpected one.

### Channel context

`target: "my"` has no value until this window actually joins a channel. `target: "<channel-name>"` tracks that channel regardless of whether this window has joined it.

### Workspace context

A `workspace` source location is a silent no-op unless the hosting app's io.Connect connection was started with the Workspaces API registered as a library, for example by passing the Workspaces library to the Browser or Desktop factory. This applies whether Working Context is used standalone, through AI Web or io.Assist `connectConfig`, or through MCP Core. Without the library, `io.workspaces` is undefined, the tracker logs a single warning, and every workspace property is skipped while non-workspace properties keep working normally.

Two further constraints apply per target:

| Target | Requirement |
| --- | --- |
| `my` | The window must be running inside an actual io.Connect Workspace, not launched as a standalone window. Otherwise tracking is silently skipped. |
| `focused` | Supported only in io.Connect Desktop; silently skipped in io.Connect Browser. |
| `hybrid` | Falls back to `focused` behavior where supported; its `my`-equivalent part still needs the window to be in a workspace. |

### Application instance context

Tracking is driven by new instance starts, not by an inventory of already-running instances. An instance of a tracked app that was already running before Working Context initialized is never picked up. Once a matching instance starts, its context is read once; later context changes from that instance are not reflected, unlike every other source location. Use the application's own context API directly if live instance updates are required. Listing several `appNames` follows the same first-match semantics as global context names.

## Model the schema

Each property declares:

- `type`: string, number, boolean, object, or array;
- optional human-readable `description`;
- exactly one source location;
- a dot-notation path within that source.

Supported source locations:

| Source | Selector |
| --- | --- |
| Global context | context names |
| Workspace | `my`, `focused`, or `hybrid` |
| Channel | `my` or a channel name |
| Application instance | application names |

Read "Match each source location to its tracker" above for environment limitations of target modes.

## Evidence to collect

- The real context object and the moment it becomes available
- The owning global context, workspace, channel, or app instance
- Exact nested path and actual value type
- Browser or Desktop environment and Workspace API availability
- Whether `io.workspaces` is defined on the `io` instance passed into the factory
- Whether the window is actually inside a Workspace, for `my`/`hybrid` targets
- Whether this window has joined a channel, for channel `my` targets
- Whether a tracked app instance was already running before Working Context initialized, and whether its context changed afterward
- Which named context or app instance actually owns the resolved value, when several are listed for one property
- io.Connect logger output from the tracker categories before assuming the schema is wrong
- Application names and lifecycle for app-instance sources
- Factory configuration in standalone, AI Web, io.Assist, or MCP
- Current output of `get()` and changes observed through `onChanged()`

## Implementation order

1. Observe the real source data.
2. Choose the narrowest source location that represents ownership correctly.
3. Define one property at a time with a precise description and matching type.
4. Initialize the factory after io.Connect.
5. Observe `get()` before wiring downstream assistant behavior.
6. Observe `onChanged()` while changing the real source.
7. Integrate the working context into AI Web, io.Assist, or MCP.
8. Ensure prompts or agent logic interpret the documented property descriptions.

## Important invariants

- Each property uses exactly one source location.
- Type mismatch logs a warning and prevents the invalid value from becoming usable context.
- A correct schema cannot recover data that is not present in the selected context.
- Workspace tracking depends on Workspace API availability and environment support; see "Match each source location to its tracker" above before assuming the schema is wrong.
- Application-instance tracking only captures a one-time snapshot taken when a new matching instance starts; it is not live and misses already-running instances.
- Global and channel context are reactive with no extra setup; workspace needs the Workspaces library and an in-workspace window; app-instance tracking is a non-reactive, new-instance-only snapshot.
- The MCP tool exposes the current aggregated Working Context; it does not create the underlying data.

## Common wrong turns

- Designing the schema from an assumed object rather than observed context
- Using a workspace target unsupported in the current environment
- Omitting the Workspaces library from the io.Connect connection, then debugging the schema instead of the missing library
- Testing a `my` workspace target in a standalone window never loaded inside an actual Workspace
- Testing `focused` or `hybrid` targets in io.Connect Browser instead of Desktop
- Assuming a channel `my` target has data before this window joins a channel
- Expecting an `appInstance` property to live-update after the instance starts, or to pick up an instance already running before Working Context initialized
- Registering the Workspaces library with a `workspaces: true` style flag instead of passing the library itself through `libraries`
- Combining several source locations in one property
- Pointing to a parent object while declaring a scalar type
- Expecting AI Web to infer a schema
- Debugging the LLM before proving Working Context contains the expected value

## Official documentation

- [Working Context Overview](https://docs-ai.interop.io/modules/working-context/overview.md)
- [Integration](https://docs-ai.interop.io/modules/working-context/integration.md)
- [API Overview](https://docs-ai.interop.io/api-reference/working-context/overview.md)
- [Schema Configuration](https://docs-ai.interop.io/api-reference/working-context/schema-configuration.md)
- [Examples](https://docs-ai.interop.io/api-reference/working-context/examples.md)
- [Add Working Context Guide](https://docs-ai.interop.io/guides/io-assist-anywhere/add-working-context.md)
