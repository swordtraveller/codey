# Reusable Docker environments

Codey exposes Docker management through the hidden `docker` toolset. It uses the host Docker CLI directly, so the Agent does not need permission to run a host Bash or PowerShell command to inspect images or create an environment.

## Enable and discover

Install Docker with a running Linux container daemon and make `docker` available on the Codey process PATH. In the conversation’s command execution settings, enable commands and at least one Docker interpreter combination. Bash executes `sh -c` in these Linux containers; PowerShell requires `pwsh` in the requested image.

The Agent discovers the tools with:

```json
{"keyword":"docker"}
```

passed to `find_hidden_toolset`. It can then call `docker_info` with `{}` to inspect daemon availability, local images, current command permissions, attached folder IDs and environments owned by the current project/conversation. Querying information is allowed while Docker command execution is disabled; requesting and stopping environments require it to be enabled. Settings are checked on each tool dispatch using the current run configuration, so discovery does not depend on a one-time startup image list. After changing settings during a conversation, the next Agent run can query again.

## Tools

| Tool | Arguments | Behavior |
| --- | --- | --- |
| `docker_info` | None | Reports `available`, `enabled`, `enabled_interpreters`, images, mountable folders and conversation environments. |
| `docker_request` | `image`, `folder_ids`, `working_folder_id`, optional `working_directory` | Uses a local image or pulls a missing one, creates and starts a reusable Linux container, and returns `environment_id`. |
| `docker_stop` | `environment_id` | Stops the container while preserving its writable layer. The next command restarts it. |
| `command_run` | Existing command arguments plus optional `environment_id` | Runs in that reusable container through the existing command rules, model audit and manual review settings. |

`environment_id` implies `environment: "docker"`. An explicit conflicting environment is rejected. Without an ID, the existing disposable Docker behavior remains available. Select an interpreter listed in `enabled_interpreters`; it must also exist inside the requested image.

## Example: .NET build and test

First inspect the project’s `global.json` and target frameworks, then choose a compatible SDK image. The following example uses `mcr.microsoft.com/dotnet/sdk:10.0` and assumes `root` is an attached folder ID returned by `docker_info`.

Call `docker_request`:

```json
{
  "image": "mcr.microsoft.com/dotnet/sdk:10.0",
  "folder_ids": ["root"],
  "working_folder_id": "root",
  "working_directory": "."
}
```

Use the returned ID for both `command_run` calls, choosing timeouts appropriate to the project:

```json
{
  "folder_id": "root",
  "environment_id": "<returned environment_id>",
  "interpreter": "bash",
  "command": "dotnet build NetDb.slnx --artifacts-path /tmp/codey/artifacts",
  "timeout_seconds": 300
}
```

```json
{
  "folder_id": "root",
  "environment_id": "<returned environment_id>",
  "interpreter": "bash",
  "command": "dotnet test NetDb.slnx --artifacts-path /tmp/codey/artifacts",
  "timeout_seconds": 300
}
```

Installed SDKs, packages, caches and other container files persist across commands and stop/start cycles. Each environment provides a writable `/tmp/codey` scratch directory in the container layer; use it for generated files and build outputs so they do not need to be written into the host-mounted project folder. Each command gets a fresh shell: shell variables and `cd` do not persist. If the environment’s configured working directory is inside the command’s selected mount, that directory is used; otherwise the selected mount root is used.

## Mounts and lifecycle

- Only explicitly selected attached project folders are mounted, at `/work/<folder_id>`, with write access. Container edits therefore change real project files. Host paths and arbitrary Docker flags are not accepted from the model.
- Containers are labeled with project, conversation and environment IDs. Reuse checks those labels and verifies bind mounts against currently attached folders. Changed or removed folders require a new environment.
- Images must provide `/bin/sh`, `sleep` and `mkdir`, with permission to create `/tmp/codey`. Codey overrides the entrypoint with a keepalive shell, adds `--init` and `no-new-privileges`, and checks that the container is running after startup. Windows images and shell-less images are unsupported.
- Codey creates `/tmp/codey` explicitly before returning a new environment and before each reused command, including for containers created by older Codey versions. `docker_info` reports this designated path without creating it. Initialization failures prevent the user command from starting; timeout or cancellation stops an existing environment.
- Failed or cancelled creation attempts remove the newly created container. Command cancellation or timeout stops the entire environment so an orphaned Docker exec command cannot continue; installed files remain available for restart.
- Running environments remain until stopped. App exit does not automatically stop or delete them. A later run in the same project/conversation can recover them with `docker_info`, including after restarting Codey.
- `docker_stop` preserves the container; there is currently no deletion tool. Delete an unwanted `codey-<environment_id>` container manually with Docker Desktop or the Docker CLI. Deleting it loses installed container files; mounted project files remain on the host.
- For .NET SDK 8 and later, `--artifacts-path /tmp/codey/artifacts` keeps `bin`/`obj` build outputs in the container scratch area across commands. Older SDKs may not support this option; use an SDK-compatible output setting or build a container-side copy of the source when necessary.

Containers use Docker’s default networking. This version does not expose custom networks, published ports, resource limits, environment variables, arbitrary host mounts, privileged mode or the Docker socket as request parameters. Image pulls and package installs use Docker/container networking independently of the read-only web tools switch.

The Docker sandbox is separate from the public application deployment described in `docker/README.md`.
