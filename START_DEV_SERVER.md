# Starting the Dev Server

This project uses a VS Code Dev Container for local development. This is the only supported way to run the project locally, regardless of your host operating system.

## Prerequisites

You need three things installed on your machine:

1. **Docker Desktop** — must be running before you open the project
2. **VS Code** with the **Dev Containers** extension (`ms-vscode-remote.remote-containers`)
3. **Git**

You do **not** necessarily need Node.js, npm, or any other runtime on your host machine.

## Getting started

1. Clone the repository and open it in VS Code.
2. When prompted, click **"Reopen in Container"** (or run the command palette action `Dev Containers: Reopen in Container`). (alternatively Ctrl+Shift+P -> Dev-Container Rebuild)
3. The container will build and automatically run the setup via `.devcontainer/on-create.sh`, which:
   - Copies `.env.example` to `.env`
   - Runs `npm run dx` (see below)
4. Once the container is ready, the dev server starts automatically via `.devcontainer/post-start.sh`.

The app will be available at `http://localhost:3000`.

## What `npm run dx` does

`dx` is the full development environment setup command. It runs these steps in order:

1. **`npm ci`** — Clean-installs all dependencies from the lockfile
2. **`npm run dx:up`** — Starts the Docker Compose services (Postgres on port 54320, Inbucket mail server on ports 2500/9000/1100, MinIO S3-compatible storage on ports 9001/9002)
3. **`npm run prisma:migrate-dev`** — Runs all Prisma database migrations against the local Postgres
4. **`npm run prisma:seed`** — Seeds the database with initial data

## What `npm run dev` does

Starts the Remix web application in development mode with hot reloading via Turbo (`turbo run dev --filter=@documenso/remix`). This is the main app at `http://localhost:3000`.

Other dev commands:

- `npm run dev:docs` — starts the documentation site
- `npm run dev:openpage-api` — starts the open page API

## What `npm run d` does

A convenience command that runs the full setup and starts the dev server in one go:

1. `npm run dx` (install + services + migrate + seed)
2. `npm run translate:compile` (compiles translations)
3. `npm run dev` (starts the dev server)

## Services

| Service       | URL                   | Purpose                    |
| ------------- | --------------------- | -------------------------- |
| Web app       | http://localhost:3000 | Main application           |
| Postgres      | localhost:54320       | Database                   |
| Inbucket      | http://localhost:9000 | Email testing UI           |
| Inbucket SMTP | localhost:2500        | SMTP server for sent mail  |
| MinIO Console | http://localhost:9001 | S3 storage admin UI        |
| MinIO API     | localhost:9002        | S3-compatible API endpoint |

## Windows: common issues

### `bash\r: No such file or directory`

This means Git checked out shell scripts with Windows line endings (CRLF). Fix it by running the following in your repository root (on the host, outside the container):

```bash
git rm --cached -r .
git reset --hard
```

This forces Git to re-checkout all files, applying the `.gitattributes` rule that enforces LF endings for `.sh` files.

To prevent this on future clones, configure Git before cloning:

```bash
git config --global core.autocrlf input
```

### Do not run `npm install` on Windows !

Never run `npm install` or `npm ci` directly on your Windows host. The lockfile and native dependencies are Linux-specific. Installing on Windows will:

- Produce a `package-lock.json` with Windows-specific platform entries, which breaks the build for everyone else
- Install native binaries (e.g. sharp) compiled for Windows that won't work inside the Linux container

All dependency installation happens inside the Dev Container. If you need to update the lockfile from a Windows machine, use the provided script which runs the install inside a Docker container:

#

```bash
npm run lock:linux
```

> [!CAUTION]
> Do not push a branch with a Windows-based npm install. If that is the case please contact your admin with this document as reference.

### Recommended `.wslconfig` for WSL2

The Dev Container runs Docker inside WSL2, which by default gets limited resources. If builds are slow, the container fails to start, or Docker runs out of memory, create or edit `C:\Users\<YourUser>\.wslconfig` with these settings:

```ini
[wsl2]
memory=8GB            # At least 8 GB; 16 GB recommended for large builds
processors=4          # Match or halve your physical core count
swap=4GB              # Swap space for memory spikes during npm ci / docker build
localhostForwarding=true  # Required for port forwarding (localhost:3000 etc.)

[experimental]
autoMemoryReclaim=gradual   # Reclaims unused memory back to Windows over time
sparseVhd=true              # Keeps the WSL2 virtual disk from growing unbounded
```

After saving, apply the new configuration:

1. **Close VS Code** (and any other WSL terminals) to avoid losing unsaved work.
2. **Stop Docker Desktop** — open Docker Desktop → Settings → quit, or right-click the system tray icon → **Quit Docker Desktop**. This ensures Docker releases its WSL2 mounts cleanly before shutdown.
3. **Shut down WSL** from PowerShell:
   ```powershell
   wsl --shutdown
   ```
4. **Verify WSL is stopped** (all distributions should show `Stopped`):
   ```powershell
   wsl --list --verbose
   ```
5. **Start Docker Desktop** again and wait until the engine status shows "Running" in the bottom-left corner.
6. **Reopen VS Code** and use `Dev Containers: Reopen in Container`.

> [!WARNING]
> Do not skip step 2. If Docker is still running when WSL shuts down, it can leave the virtual disk in a dirty state, which may cause Docker to fail on next start with "unexpected WSL error" or require a factory reset.

**Why these matter:**

- **memory** — `npm ci`, Prisma migrations, and the Docker Compose services (Postgres, MinIO, Inbucket) run concurrently and can easily exceed the WSL2 default of ~50% host RAM on lower-spec machines.
- **processors** — More cores speed up Turbo parallel builds and TypeScript type-checking.
- **swap** — Prevents OOM kills during peak usage (e.g. `npm run dx` which installs, builds, migrates, and seeds in sequence).
- **localhostForwarding** — Without this, `http://localhost:3000` on the Windows host won't reach the container.
- **autoMemoryReclaim / sparseVhd** — Prevents WSL2 from hoarding RAM and disk space after the dev server is stopped.

### Running the dev server natively on Windows (without the container)

This is not supported. While Node.js and Postgres can run on Windows, the project relies on shell scripts, Docker Compose for services, and Linux-specific tooling throughout. The Dev Container is the intended development environment for all platforms.
