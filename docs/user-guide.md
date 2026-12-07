# fglpkg User Guide

This guide covers the day-to-day usage of fglpkg, the package manager for Genero BDL projects.

## Table of Contents

- [Getting Started](#getting-started)
- [Installing fglpkg](#installing-fglpkg)
- [Keeping fglpkg Up to Date](#keeping-fglpkg-up-to-date)
- [Setting Up Your Environment](#setting-up-your-environment)
- [Shell Completion](#shell-completion)
- [Creating a New Project](#creating-a-new-project)
- [Managing Dependencies](#managing-dependencies)
- [Publishing a Package](#publishing-a-package)
- [Validating with `fglpkg lint`](#validating-with-fglpkg-lint)
- [Deprecating & Relocating Packages](#deprecating--relocating-packages)
- [Working with Java JARs](#working-with-java-jars)
- [Webcomponent Packages](#webcomponent-packages)
- [Distributable Scripts](#distributable-scripts)
- [Lifecycle Hooks](#lifecycle-hooks)
- [Package Documentation](#package-documentation)
- [Registry Authentication](#registry-authentication)
- [Secondary Repositories (JFrog Artifactory)](#secondary-repositories-jfrog-artifactory)
- [Workspaces (Monorepos)](#workspaces-monorepos)
- [Lock Files](#lock-files)
- [Package Signature Verification](#package-signature-verification)
- [Character Encoding Compatibility](#character-encoding-compatibility)
- [Auditing dependencies for vulnerabilities](#auditing-dependencies-for-vulnerabilities)
- [Software Bill of Materials (SBOM)](#software-bill-of-materials-sbom)
- [Package Ownership](#package-ownership)
- [Troubleshooting](#troubleshooting)

---

## Getting Started

fglpkg manages three kinds of assets for your Genero BDL projects:

- **BDL packages** — compiled Genero modules (`.42m`, `.42f`, `.sch` files) published to a registry
- **Java JARs** — Java libraries downloaded from Maven Central (or custom URLs), needed when your BDL code calls into Java
- **Webcomponent packages** — html/css/js bundles published under a `COMPONENTTYPE` name and consumed by `WEBCOMPONENT` form fields. See [Webcomponent Packages](#webcomponent-packages).

## Installing fglpkg

### Download a Pre-built Binary

Visit the [Releases page](https://github.com/4js-mikefolcher/fglpkg/releases) and download the binary for your platform:

| Platform | Binary |
|---|---|
| Linux (Intel) | `fglpkg-linux-amd64` |
| Linux (ARM) | `fglpkg-linux-arm64` |
| macOS (Apple Silicon) | `fglpkg-darwin-arm64` |
| macOS (Intel) | `fglpkg-darwin-amd64` |
| Windows (Intel) | `fglpkg-windows-amd64.exe` |
| Windows (ARM) | `fglpkg-windows-arm64.exe` |

Place the binary in a directory on your `PATH`:

```bash
# macOS / Linux
sudo cp fglpkg-darwin-arm64 /usr/local/bin/fglpkg
sudo chmod +x /usr/local/bin/fglpkg
```

```powershell
# Windows — copy to a directory in your PATH
copy fglpkg-windows-amd64.exe C:\tools\fglpkg.exe
```

Verify the installation:

```bash
fglpkg version
```

### Build from Source

If you have Go installed:

```bash
git clone https://github.com/4js-mikefolcher/fglpkg.git
cd fglpkg
go build -o fglpkg ./cmd/fglpkg
sudo cp fglpkg /usr/local/bin/
```

## Keeping fglpkg Up to Date

fglpkg can update itself, so you don't have to re-download and re-copy the binary by hand.

```bash
fglpkg self-update            # download, verify, and install the latest release
fglpkg self-update --check    # report whether a newer version exists, then exit
fglpkg self-update --yes      # skip the confirmation prompt (for scripts)
fglpkg self-update --force    # reinstall even if already on the latest version
```

**What it does.** `self-update` asks the registry for the latest stable release, downloads the
build for your OS and architecture, and — before installing anything — verifies:

1. an **Ed25519 release signature** chained to a root key pinned inside your fglpkg binary
   (authenticity — the release really came from the fglpkg maintainers), and
2. the **SHA-256 checksum** of the download (integrity — it arrived intact).

Only then does it atomically replace the running executable. If either check fails it aborts
without touching your installed binary and prints a manual-download link with instructions.

Scope is deliberately narrow — **latest stable only**: no version pinning, no pre-release
channel, and no downgrade. The only manual recovery path is the download link shown on failure.

**When it won't run.** Self-update refuses on a `dev` build (one you built from source) and on an
install that looks managed by a package manager such as Homebrew — update those the way you
installed them.

**After upgrading: one install needs the network.** Projects that depend on web components get
their bundles re-downloaded on the *first* `fglpkg install` after the upgrade, once per project.
Older fglpkg did not record which version of a web component it had extracted, so a store written
by one cannot be shown to match the lock — and fglpkg re-installs rather than assume. Every run
after that is a no-op again. BDL packages and JARs are unaffected. If you build in a sealed
environment, run one install with network access after upgrading, or warm the store before cutting
it off.

### Update notices

fglpkg also tells you, passively, when a newer version is out. After a command finishes, it
prints a short notice to standard error:

```
─────────────────────────────────────────────
 A new fglpkg is available: 3.8.0 → 3.9.0
 Run 'fglpkg self-update' to upgrade.
─────────────────────────────────────────────
```

The notice appears on every command while a newer release is known, and comes from a remembered
answer — so it is instant and works offline. fglpkg asks the registry at most once every 24 hours,
in the background, and that refresh never blocks your command, changes its exit code, or reports
network errors. The whole feature is automatically silent for `dev` builds, in CI, and when output
is piped or redirected (not an interactive terminal).

To turn it off, set `FGLPKG_NO_UPDATE_CHECK=1`, or configure it in `~/.fglpkg/config.json`:

```json
{
  "updateCheck": false,
  "updateCheckInterval": "24h"
}
```

`updateCheckInterval` is a Go duration string (e.g. `"12h"`, `"48h"`); the default is `24h`.
fglpkg records the last check time and last seen version in `~/.fglpkg/update-check.json`, a
file it manages automatically — separate from your hand-edited `config.json` settings.

## Setting Up Your Environment

fglpkg manages the Genero environment variables so the runtime can find everything an installed package
ships — modules, JARs, forms and styles, schemas, images, and configuration.

### macOS / Linux

Add to your shell profile (`~/.bashrc`, `~/.zshrc`, or equivalent):

```bash
eval "$(fglpkg env --global)"
```

Then reload your shell:

```bash
source ~/.bashrc
```

Use `--global` in your shell profile so it always includes all globally installed packages, regardless of your current directory.

### Windows (PowerShell)

Pass `--shell powershell` and pipe into `Invoke-Expression`:

```powershell
fglpkg env --global --shell powershell | Invoke-Expression
```

To make it permanent, add that line to your PowerShell profile (`$PROFILE`).

The flag is required. Without it, `fglpkg env` emits Command Prompt syntax on
Windows, which PowerShell cannot run: `SET` is an alias for `Set-Variable`, not
cmd's `set`, and `%VAR%` is not variable expansion. `--shell powershell` emits
assignments PowerShell understands:

```powershell
$env:FGLLDPATH = 'C:\Users\you\.fglpkg\merged' + $(if ($env:FGLLDPATH) { ';' + $env:FGLLDPATH })
$env:CLASSPATH = 'C:\Users\you\.fglpkg\jars\.classpath.jar' + $(if ($env:CLASSPATH) { ';' + $env:CLASSPATH })
```

### Windows (cmd.exe)

Write the output to a batch file and `call` it:

```cmd
fglpkg env --global --shell cmd > setup-env.bat
call setup-env.bat
```

`--shell cmd` is the default on Windows, so it can be omitted; naming it is
clearer in a script that another shell might later run.

Prefer this over `FOR /F "tokens=*" %i IN ('fglpkg env --global') DO %i`. That
recipe looks convenient but silently loses your existing values: the `%VAR%`
reference in the generated line arrives on stdout as literal text, and `FOR /F`
does not re-expand it. A batch file is parsed line by line as it executes, so the
reference resolves correctly.

`fglpkg env --shell cmd` outputs `SET` commands:

```
SET FGLLDPATH=C:\Users\you\.fglpkg\merged;%FGLLDPATH%
SET CLASSPATH=C:\Users\you\.fglpkg\jars\.classpath.jar;%CLASSPATH%
SET FGLRESOURCEPATH=C:\Users\you\.fglpkg\packages\poiapi\com\fourjs\poiapi;%FGLRESOURCEPATH%
```

### Windows (Git Bash / WSL)

Use `--shell sh`, because the default on Windows is Command Prompt syntax that a
POSIX shell cannot `eval`:

```bash
eval "$(fglpkg env --global --shell sh)"
```

The path separator stays `;` — it is what the Genero runtime you are configuring
expects on Windows, whichever shell sets the variable.

### Paths with spaces and other special characters

`fglpkg env` quotes a value when it contains a character the target shell would
otherwise split on or interpret, and leaves it unquoted otherwise. A path made of
ordinary characters is emitted exactly as earlier releases emitted it, so existing
shell profiles and Genero Studio settings keep working unchanged.

```bash
# no special characters — unquoted, as before
export FGLLDPATH=/home/you/.fglpkg/merged"${FGLLDPATH:+:$FGLLDPATH}"

# contains a space — quoted
export FGLIMAGEPATH='/Users/jane doe/proj/.fglpkg'"${FGLIMAGEPATH:+:$FGLIMAGEPATH}"
```

Two characters cannot be represented in Command Prompt syntax at all: a literal
`%` (cmd expands it, and `%%` is an escape only inside a `.bat` file) and a
literal `"`. If a package path contains either, `fglpkg env --shell cmd` warns on
stderr and still prints the line — use `--shell powershell` instead, or rename the
directory. PowerShell and POSIX shells can represent any path.

Genero Studio output (`--gst`) is never quoted: it is a file format Genero Studio
parses, not shell syntax, so `--shell` does not apply to it and is rejected if
combined with it.

### Genero Studio

Run `fglpkg env --gst` and paste the output into your project's environment variable settings:

```
FGLLDPATH=$(ProjectDir)/.fglpkg/merged;$(FGLLDPATH)
CLASSPATH=$(ProjectDir)/.fglpkg/jars/.classpath.jar;$(CLASSPATH)
FGLRESOURCEPATH=$(ProjectDir)/.fglpkg/packages/poiapi/com/fourjs/poiapi;$(FGLRESOURCEPATH)
```

Genero Studio translates `$(ProjectDir)` to the actual project path and `;` to the platform-specific separator automatically.

For a project whose web components ship a Genero Studio descriptor, `--gst` also emits `GSTWCDIR`, the variable Studio's Form Designer reads to populate the `componentType` list:

```
GSTWCDIR=$(ProjectDir)/.fglpkg/webcomponents/wcsettings;$(GSTWCDIR)
```

`GSTWCDIR` names the directory holding the components' `.wcsettings` descriptors and their optional icons — **not** the directory holding the components themselves. That is the same split Genero uses in `$FGLDIR/webcomponents/`, where `fglgallery/` holds the component and `wcsettings/fglgallery.wcsettings` describes it. A package authors its descriptor inside the component directory (`webcomponents/MyWidget/MyWidget.wcsettings`), and `fglpkg install` mirrors it into `.fglpkg/webcomponents/wcsettings/`; the line is emitted only when at least one descriptor is installed. `GSTWCDIR` is a directory list, so the appended `$(GSTWCDIR)` keeps Genero's built-in descriptors resolvable.

There is no automatic apply for `--gst` (unlike the shell modes' `eval`): paste the lines into the project's environment variable settings — a Genero Studio Environment Set — by hand.

### Environment Output Modes

`fglpkg env` varies its output depending on context and flags:

| Command | Scope | Format | Use case |
|---|---|---|---|
| `fglpkg env` | Auto (local if in project) | Shell syntax (see `--shell`) | Project-specific builds |
| `fglpkg env --global` | All global packages | Shell syntax (see `--shell`) | Shell profile setup |
| `fglpkg env --local` | Local `.fglpkg/` only | Shell syntax (see `--shell`) | Force local scope |
| `fglpkg env --gst` | Local `.fglpkg/` only | Genero Studio format | Genero Studio projects |
| `fglpkg env --gwa` | Local, then global | `--webcomponent` flags | Splice into `gwabuildtool` |

`--shell` selects which shell syntax the first three emit:

| `--shell` | Aliases | Emits | Load with |
|---|---|---|---|
| `sh` | `bash`, `zsh` | `export VAR=…"${VAR:+:$VAR}"` | `eval "$(fglpkg env)"` |
| `powershell` | `pwsh` | `$env:VAR = … + $(if …)` | `fglpkg env --shell powershell \| Invoke-Expression` |
| `cmd` | — | `SET "VAR=…;%VAR%"` | `fglpkg env --shell cmd > setup-env.bat && call setup-env.bat` |

The default is `cmd` on Windows and `sh` everywhere else — the same two shapes
earlier releases produced, so omitting `--shell` changes nothing. `--shell` does
not apply to `--gst` or `--gwa` and is rejected if combined with either.

Key points:
- Existing values are preserved — fglpkg **prepends** its paths, never replaces them
- Installed packages are exposed through a single merged `FGLLDPATH` entry (see below)
- Installed JARs are exposed through a single generated `.classpath.jar` anchor on `CLASSPATH` (see [Working with Java JARs](#working-with-java-jars))
- A variable is emitted **only** when a package actually ships matching files, so you never get an
  empty export
- Diagnostics (see [Resource collisions](#resource-collisions)) go to **stderr**, so
  `eval "$(fglpkg env)"` stays safe and `--gst` output stays a strict `VAR=value` list

### Which variables are emitted

| Variable | Resolves | Emitted as | Populated from |
|---|---|---|---|
| `FGLLDPATH` | program modules (`*.42m`, `*.42r`, `*.42x`) | the merged root, plus any uncovered store dir | see [the merged FGLLDPATH root](#the-merged-fglldpath-root) |
| `CLASSPATH` | Java JARs | a single `.classpath.jar` anchor (one entry, regardless of JAR count) | `.fglpkg/jars/` |
| `FGLRESOURCEPATH` | program resources (`*.42f`, `*.42s`, `*.4ad`, `*.4st`, `*.4sm`, `*.4tb`, `*.4tm`, `*.iem`) | directories | every directory in a package that holds one |
| `FGLDBPATH` | database schemas (`*.sch`, `*.val`, `*.att`) | directories | every directory in a package that holds one |
| `FGLIMAGEPATH` | webcomponents, images (`*.png`, `*.jpg`, `*.jpeg`, `*.gif`, `*.svg`, `*.bmp`, `*.ico`, `*.tiff`, `*.tif`), icon fonts (`*.ttf`) | directories | `.fglpkg/` (for webcomponents) + every image directory in a package |
| `FGLPROFILE` | configuration | **files**, not directories | each package's declared [`profile`](#profile) entries |

The file kinds above are the complete lists from the Genero reference manual, not a
sample — plus `*.jpeg` and `*.tif`, the alternate spellings of two image formats the
manual's table lists only as `*.jpg` and `*.tiff`. Three kinds are easy to overlook
when packaging:

- **`.iem`** — compiled message files (`fglmkmsg`), used by `OPTIONS HELP FILE`. Neither
  `fglcomp` nor `fglform` produces one, so it is often missing from build scripts.
- **`.val` / `.att`** — a Genero database schema is *three* files, not one. Both are legacy
  (backward compatibility only), but `fgldbsch` still emits them and they resolve through
  `FGLDBPATH`.
- **`.ttf`** — with an image-to-font-glyph mapping file, a bare image name resolves to a
  glyph in a font file, and Genero requires that font's directory on `FGLIMAGEPATH`.

One gap fglpkg cannot close automatically: `FGLIMAGEPATH` accepts *file* entries as well as
directories — an [image-to-font-glyph mapping file](https://4js.com/online_documentation/fjs-fgl-manual-html/fgl-topics/c_fgl_EnvVariables_FGLIMAGEPATH.html)
tells Genero how to turn `"smiley"` into a glyph. Mapping files have no reserved extension
(the manual's own example is `image2font.txt`), so fglpkg cannot recognize one by sight. If
your package ships a custom icon map, its consumers must add it to `FGLIMAGEPATH` by hand.

Two shapes, and the difference matters:

- **`FGLLDPATH` is namespace-addressed.** A module is found by its `PACKAGE` path, which is why
  fglpkg can remap every installed module into one synthetic merged tree.
- **`FGLRESOURCEPATH`, `FGLDBPATH` and `FGLIMAGEPATH` are basename-addressed** and searched
  **non-recursively**. There is no namespace to remap, so fglpkg points them at the real directories
  holding the files — which means the *leaf* directory, not the package's store root. A package whose
  forms sit at `packages/poiapi/com/fourjs/poiapi/Customer.42f` puts exactly that directory on the
  path. It also means a package's store directory stays load-bearing for resources even after the
  merged root has taken it off `FGLLDPATH`.
- **`FGLPROFILE` is not a search path at all.** It is an ordered list of files: Genero loads and
  merges every one of them, and where the same entry key appears twice the **last file loaded wins**.
  That is the reverse of a search path, so fglpkg emits `FGLPROFILE` in the reverse order too — see
  [below](#resource-collisions). fglpkg lists package profiles *before* your existing value, so your
  own settings still override a package's defaults.

<a id="resource-collisions"></a>
### Resource collisions

Because resources are looked up by **basename**, two packages that both ship `Customer.42f` (or the
same `zoom.4st`, or a colliding `.sch`) shadow each other. Unlike a `PACKAGE` namespace clash, there
is nothing to disambiguate them with — so fglpkg cannot prevent it, and instead makes it **loud**:

```
$ eval "$(fglpkg env --local)"
warning: FGLRESOURCEPATH: "Customer.42f" is shipped by both "poiapi" (local) and "reportkit" (global).
warning:   These variables are searched by basename, first match wins: the copy in
warning:   /home/you/proj/.fglpkg/packages/poiapi/com/fourjs/poiapi will be used and reportkit's is shadowed.
warning:   Rename one of the two files, or set FGLRESOURCEPATH yourself to pick a winner.
```

Every physical line carries the `warning:` prefix, so grepping stderr for it gives you the
whole diagnostic rather than just its first line.

The order is deterministic, so the winner is reproducible rather than an accident:

1. **Local scope before global** — a project's own copy always wins.
2. **Packages in name order** within a scope.
3. **First on the path wins.**

`FGLPROFILE` keeps the same *precedence* but needs the opposite *order*. Because the last file loaded
wins rather than the first, listing local ahead of global would let a globally installed package
override the project's own — silently, since both files load without complaint. So fglpkg emits
profiles back to front: global before local, reverse name order within a scope. The winner is the
same package that would win a resource collision; only the position in the list is flipped. A
package's own `profile` array is *not* reversed — there, last-listed winning is what the author
already means.

Two more rules worth knowing:

- The **same package** installed both locally and globally is *precedence, not a clash*, and is not
  reported — the same rule that governs `PACKAGE` namespaces across scopes.
- One package shipping the same basename in **two of its own directories** is reported too; the second
  copy is unreachable.

Warnings never change the exit status and never appear on stdout.

> **Note** — the default `files` globs are `["*.42m", "*.42f", "*.sch"]`, so a package ships forms and
> schemas out of the box but **not** styles, action defaults or images. To ship those, list them
> explicitly: `"files": ["*.42m", "*.42f", "*.sch", "*.4st", "*.png"]`.

> Workspace member directories are **not** scanned for resources. A member is a *source* tree (`.per`,
> not `.42f`), and where its build drops compiled output is project-specific — so fglpkg would be
> guessing. Members still contribute to `FGLLDPATH` as before.

### The merged FGLLDPATH root

Each namespaced package declares a Genero `PACKAGE` (e.g. `PACKAGE com.fourjs.poiapi`). fglpkg records
those namespaces when the package is published, and at install time it builds a **merged root** —
`.fglpkg/merged` for a local project, `~/.fglpkg/merged` globally — where every namespaced `.42m` is
laid out by its namespace path (`com/fourjs/poiapi/PoiApi.42m`). `fglpkg env` then adds that one
directory to `FGLLDPATH` instead of one entry per installed package, so `IMPORT FGL com.fourjs.poiapi.PoiApi`
resolves to the namespace-correct path no matter what the package or its store directory is named.

- The merged root is a **derived cache**. It is built by hard-linking each module into place (a copy is
  used when hard links aren't available — a different filesystem, or Windows), so it costs almost no
  extra disk, and you can delete it at any time.
- `install` and `remove` keep it up to date automatically. If it is ever missing or stale — you deleted
  it, or edited `.fglpkg/packages/` by hand — rebuild it with **`fglpkg relink`** (add `--local` /
  `--global` to target one scope).
- Two installed packages that declare the **same** `PACKAGE` namespace is a hard error at install time,
  rather than one silently shadowing the other.
- Packages published before namespaces were recorded, and packages with no namespace, keep their
  historical per-package `FGLLDPATH` entry — nothing about those changes.
- The merged root holds **modules only**. Forms, schemas, images and profiles are not remapped into
  it, so a package's store directory keeps feeding `FGLRESOURCEPATH` / `FGLDBPATH` / `FGLIMAGEPATH` /
  `FGLPROFILE` even once the merged root has taken it off `FGLLDPATH`.
- `.fglpkg/merged` is git-ignored by the `init` templates; never commit it (rebuild it instead).

### Home Directory

Everything fglpkg manages lives under `~/.fglpkg` by default. Override this by setting the `FGLPKG_HOME` environment variable:

```bash
# macOS / Linux
export FGLPKG_HOME=/opt/fglpkg
```

```cmd
REM Windows
SET FGLPKG_HOME=C:\fglpkg
```

#### Separating global packages from config and credentials

`FGLPKG_HOME` holds two different things: your user **config** (`config.json`) and **credentials**
(`credentials.json`), and — by default — the **global package store** (`packages/`, `jars/`,
`webcomponents/`, `merged/`). You can relocate just the package store with `FGLPKG_GLOBAL_DIR`,
leaving config and credentials under `FGLPKG_HOME`:

```bash
# Bind global packages to the Genero version, keep config/credentials in ~/.fglpkg
export FGLPKG_GLOBAL_DIR="$FGLDIR/fglpkg"
```

Resolution of the global package root, highest precedence first:

1. `FGLPKG_GLOBAL_DIR`, if set;
2. `FGLPKG_HOME`, if set — it has always governed the package store, so setting it keeps packages
   under it (nothing moves unexpectedly);
3. `$FGLDIR/fglpkg`, when `FGLDIR` is set and that path is **writable** — so a default install is
   bound to the Genero version rather than the user home;
4. `~/.fglpkg`.

Config and credentials always resolve from `FGLPKG_HOME` (or `~/.fglpkg`), never from
`FGLPKG_GLOBAL_DIR`. If you relocate the package root on a machine that already had global packages
under `~/.fglpkg`, `fglpkg` prints a note (on stderr) pointing at the old location so nothing appears
to silently vanish. The note repeats on each command until the relocation is resolved — either
reinstall the packages under the new root, or set `FGLPKG_GLOBAL_DIR=~/.fglpkg` to keep the old one.

## Shell Completion

`fglpkg completion <shell>` prints a completion script for your shell. It takes
exactly one positional argument — the shell name — one of `bash`, `zsh`, `fish`,
or `powershell` (`pwsh` is accepted as an alias of `powershell`):

```bash
fglpkg completion bash
fglpkg completion zsh
fglpkg completion fish
fglpkg completion powershell
```

Source it for the current session, or install it permanently. For example, with
bash:

```bash
# current session
source <(fglpkg completion bash)

# permanent
fglpkg completion bash > /etc/bash_completion.d/fglpkg
```

For PowerShell, add it to your `$PROFILE`:

```powershell
fglpkg completion powershell | Out-String | Invoke-Expression
```

## Creating a New Project

To start a new Genero BDL project with fglpkg:

```bash
mkdir myproject
cd myproject
fglpkg init
```

This interactively prompts for the fields a publishable package needs — name, version, description, author, license (default `UNLICENSED`), and repository — then writes a `fglpkg.json`. The repository is **auto-detected from the project's git `origin` remote** when present (SCP-style remotes like `git@github.com:acme/myproject.git` are normalised to `https://github.com/acme/myproject`) and offered as the default; if there is no git repo or no `origin`, you are prompted for it. A final prompt offers the optional Genero version constraint, showing the detected runtime version — press Enter to skip it, type `current` to pin the current major (e.g. `^6.0.0`), or enter your own constraint.

Pass `--yes` (or run with a non-interactive stdin, e.g. in CI or scaffolding) to skip the prompts and accept the defaults instead of blocking:

```bash
fglpkg init --yes
```

> **Editing your answer.** The prompts read a whole line and have no line editor, so **Backspace works but the arrow keys do not** — left/right, Home/End and Delete do nothing. To change something you have already typed, backspace over it, or press Enter and edit `fglpkg.json` afterwards. Earlier versions let those keypresses through as raw escape characters, which could end up saved in the manifest and published with the package; they are now discarded. A stray <kbd>Esc</kbd> is discarded on its own, so anything you type after it is still kept. In-place line editing is being considered separately.

### Scaffolding from a template

Pass `--template` (`-t`) to scaffold a starter layout instead of writing a bare `fglpkg.json`. Three templates are built in:

```bash
fglpkg init [--template <library|app|webcomponent>] [--yes]
```

| Template | Scaffolds |
|---|---|
| `library` | A publishable BDL package — `README.md`, `.gitignore`, and a sample `Lib.4gl` module |
| `app` | An application project that consumes packages (not published) — `README.md`, `.gitignore`, and a `Main.4gl` |
| `webcomponent` | A Genero webcomponent package — a `webcomponents/MyWidget/` bundle (html/css/js), plus `README.md` and `.gitignore` |

```bash
fglpkg init --template library
fglpkg init -t webcomponent
fglpkg init --template app --yes
```

Templates declare no external dependencies, so `fglpkg install` immediately after `init` never references a package that might not exist. Existing files are never overwritten.

A freshly created manifest looks like this (with `repository` filled in from the git remote):

```json
{
  "name": "myproject",
  "version": "0.1.0",
  "license": "UNLICENSED",
  "repository": "https://github.com/acme/myproject",
  "dependencies": {}
}
```

## Managing Dependencies

### Local vs Global (Context-Aware)

fglpkg automatically detects whether to install packages locally or globally:

- **Inside a project** (directory has `.fglpkg/` or `fglpkg.json`): packages install to `.fglpkg/` in the project directory.
- **Outside a project**: `fglpkg install <pkg>` initialises the current directory as a project and installs locally to `.fglpkg/`. The generated `fglpkg.json` is named after the directory (lowercased, with separators collapsed — `My_Proj/` becomes `my-proj`); edit it before publishing if you want a different name. (A bare `fglpkg install`, with nothing to add, needs an existing `fglpkg.json`.)

You can override this with flags:

```bash
fglpkg install <pkg> --local     # force local .fglpkg/ (initialises a project here if needed)
fglpkg install <pkg> --global    # force the shared global store (default ~/.fglpkg/, relocatable via FGLPKG_GLOBAL_DIR)
```

**`--global` outside a project** installs the package (and its dependencies) into the shared global store and writes **nothing** to the current directory — no `fglpkg.json`, no `fglpkg-lock.json`, no `.fglpkg/`. The global store keeps no manifest or lock of its own; it is tracked by scanning what is installed (see `fglpkg list --global`). Inside a project, `--global` still records the dependency in the project's `fglpkg.json` while installing to the shared store. If you pass both `--local` and `--global`, `--local` wins.

A directory counts as a project when it holds an `fglpkg.json` or a local `.fglpkg/` install directory. Your **home directory is not** a project, even though it holds `~/.fglpkg` — that is fglpkg's own home (config, credentials, and by default the global store), not a local install directory. Global commands run from `$HOME` therefore behave as they do anywhere else outside a project.

These flags work on `install`, `remove`, `update`, `list`, and `env`.

When using local installs, add `.fglpkg/` to your `.gitignore`.

### Installing All Dependencies

If your project already has a `fglpkg.json` with dependencies listed, install them all:

```bash
fglpkg install
```

This resolves the dependency graph, writes a lock file (`fglpkg-lock.json`), downloads BDL packages from the registry, and downloads Java JARs from Maven Central. Because `fglpkg.json` exists, packages are installed locally to `.fglpkg/` by default.

Each installed package reports **why it is there**:

```
  ✓ poiapi@1.6.5  (direct dependency)
  ✓ myutils@1.0.0  (required by: poiapi)
  ✓ logft@2.0.0  (required by: this project, poiapi)
```

- **`(direct dependency)`** — your own `fglpkg.json` asks for it. These are the packages you chose.
- **`(required by: …)`** — something else pulled it in. Removing the named package removes the need for this one.
- A package can be both: listed in your `fglpkg.json` *and* needed by a dependency, which reads as `required by: this project, poiapi`.

In `fglpkg-lock.json` the same relationship is stored as a `requiredBy` list, in which your own project appears as the fixed marker `"<root>"`. That is a storage value, not a package name — nothing is published under it, and you never need to type it.

### Adding a Package

To add a BDL package dependency:

```bash
# Add the latest version
fglpkg install myutils

# Add a specific version
fglpkg install myutils@1.2.0
```

This resolves the version, adds it to your `fglpkg.json`, and installs it.

It is all-or-nothing: if the install fails for any reason — the download, a signature refusal, a file collision — `fglpkg.json` and `fglpkg-lock.json` are put back exactly as they were. A failed `install` never leaves the project declaring a version it does not have, which would otherwise be invisible: a lock that names a version the disk lacks is the one thing the replay commands are meant to catch, and the lock is what they trust.

### Dependency Scopes (prod / dev / optional)

Packages can be recorded under three scopes depending on when they should be installed:

| Scope | When installed | Added to | Transitively pulled? |
|---|---|---|---|
| `dependencies` (prod) | Always | default, or `-P` / `--save-prod` | Yes — consumers get these too |
| `devDependencies` | Developer workflows only, skipped with `--production` | `-D` / `--save-dev` | No — a library's dev deps are private to it |
| `optionalDependencies` | Attempted like prod, but failures warn and continue | `-O` / `--save-optional` | Yes — and the optional tolerance inherits to transitive deps |

```bash
fglpkg install mytester -D         # add to devDependencies
fglpkg install telemetry -O        # add to optionalDependencies
fglpkg install core-lib -P         # explicit prod (same as no flag)
fglpkg install --production        # install everything EXCEPT devDependencies
```

`--production` is intended for CI / deployment builds: it skips the dev scope entirely and still attempts optional packages, warning on failure. It does NOT overwrite `fglpkg-lock.json`, so a production install cannot accidentally strip dev entries from the lock recorded by the developer.

Peer dependencies are intentionally not supported — they solve a JS/TS singleton problem (React, TypeScript) that has no clean analog in BDL's module layout. Use a version constraint on a prod dep if you need callers to align on a version.

### Removing a Package

```bash
fglpkg remove myutils
```

`remove` drops the package from whichever scope it lives in (`dependencies`, `devDependencies`, or `optionalDependencies`) — telling you which one — then re-resolves the remaining graph and rewrites `fglpkg-lock.json`, so the removed package and any now-orphaned transitive dependencies do not reappear on the next install.

What happens on disk depends on the install context (see [Local vs Global](#local-vs-global-context-aware)):

- **Local project (`.fglpkg/`)** — the removed package, plus any transitive dependencies the graph no longer needs, are pruned from `.fglpkg/`.
- **Global (`~/.fglpkg/`)** — packages and JARs there are shared across projects, so they are left on disk; only `fglpkg.json` and `fglpkg-lock.json` are updated.

Removing the **last** dependency empties the graph, so `fglpkg-lock.json` is deleted rather than left behind as an empty file.

#### Uninstalling a global tool

Everything above is about a *project's* dependencies. **Outside a project**, there is no manifest to edit, and `fglpkg remove <pkg> --global` instead uninstalls the package from the shared global store — the way back out of `fglpkg install <pkg> --global`:

```bash
fglpkg remove fglunit --global     # from anywhere; nothing is written to the current directory
```

The store keeps no manifest or lock of its own, so what is installed — and what depends on what — is recovered by scanning: the bundled `fglpkg.json` of each installed package, plus the ownership record for web components (which install only into `webcomponents/` and so have no package directory of their own). Everything the removal deletes is something the named package owns:

- the named package goes, along with its web-component bundles and any JAR **it declared** that no remaining package declares;
- anything else in the store stays. A shared store also holds artifacts put there for a *project* — `fglpkg install --global` run inside a project records the dependency in that project's `fglpkg.json` and stores the JARs here — and those are invisible from inside the store. "No installed package declares this" does not mean "nothing needs it";
- it **warns** if another installed package still depends on what you removed (the store has no lock that would catch it later);
- it **reports, but does not delete,** packages that were pulled in as dependencies of what you removed and are now referenced by nothing. The store cannot tell a package installed as a dependency from one you installed in its own right, so it names them and leaves the choice to you.

Web components can be removed by name like any other package, even though `fglpkg list --global` does not list them.

A package that isn't in the store is reported as such — never a ✓. Because deleting from a store shared by every project shouldn't be inferred from an empty directory, `--global` is required: a bare `fglpkg remove <pkg>` outside a project tells you so rather than guessing.

If the registry can't be reached to re-resolve, `remove` still updates the manifest, prints a warning, and leaves the lock untouched — run `fglpkg install` once you're back online to reconcile.

`remove` is a convenience, not the only supported path: it is equivalent to deleting the dependency from `fglpkg.json` and running `fglpkg install`, which reconciles the lock and prunes disk the same way (see [Editing fglpkg.json by Hand](#editing-fglpkgjson-by-hand)). What `remove` adds is the `preuninstall` hook and the "which scope was it in" message.

### Editing fglpkg.json by Hand

You do not have to go through `fglpkg install` / `fglpkg remove` to change your dependencies — editing `fglpkg.json` in an editor is fully supported. The lock records the dependency constraints it was resolved from, so the next `install` notices the edit, re-resolves, and reports what changed:

```
$ fglpkg install
Lock file is stale (dependency "poiapi" was removed from dependencies) — re-resolving...
```

This works in both directions: a dependency you **add** by hand is installed, and one you **delete** is removed from `fglpkg-lock.json` *and* deleted from `.fglpkg/` (see [Pruning](#pruning-converging-on-the-manifest) below). Constraint changes, scope moves (prod ↔ dev), Java coordinate changes, and `registry` pin changes all count as edits.

> A lock written by fglpkg 4.0.5 or earlier carries no record of the dependencies it was resolved from, so the first `install` after upgrading re-resolves once to record them. That re-resolve can move versions within your existing constraints; run it somewhere you can review the resulting `fglpkg-lock.json` diff.

### Pruning: Converging on the Manifest

For a **local** (`.fglpkg/`) install, `install` and `update` both delete installed artifacts the dependency graph no longer requires — packages, webcomponent bundles, and orphaned JARs:

```
$ fglpkg install
Lock file is stale (dependency "poiapi" was removed from dependencies) — re-resolving...
  pruned package poiapi
  pruned jar poi-5.3.0.jar
```

This matters because `.fglpkg/packages/` is not an inert cache: `fglpkg env` puts it on `FGLLDPATH`. An orphan left there stays importable, so code that should have stopped compiling keeps compiling on your machine and breaks on a fresh clone. Pruning is also what keeps `fglpkg list` honest — an orphan the lock no longer records still shows up under `fglpkg list --flat`, which reports what is on disk.

Two deliberate limits:

- **Global (`~/.fglpkg/`) installs are never pruned.** Those packages and JARs are shared across every project, so pruning them against one project's graph would delete another project's dependencies. Only `fglpkg-lock.json` is updated.
- **`--production` never prunes.** It resolves a deliberately narrowed graph (no dev scope), so pruning against it would delete a developer's dev packages.

Use `--no-prune` to keep orphans on disk for a single run:

```bash
fglpkg install --no-prune
fglpkg update --no-prune
```

Note that pruning deletes anything under `.fglpkg/packages/`, `.fglpkg/jars/`, and `.fglpkg/webcomponents/` that the graph does not account for — including files you placed there by hand. Those directories are fglpkg-managed; keep local patches somewhere else, or use `--no-prune`.

### Updating Dependencies

Once a `fglpkg-lock.json` exists, `fglpkg install` will **not** fetch a newer version of a dependency just because one was published — even if your version constraint (e.g. `^1.0.0`) would allow it. `install` re-resolves when `fglpkg.json` has changed (including by hand); otherwise it validates the existing lock against disk and stops there (`Lock file is up to date... Nothing to install`).

Pulling a teammate's version bump is a different case, and plain `install` is the right command for it. When a colleague commits a new `fglpkg.json` and `fglpkg-lock.json`, `fglpkg install` installs what the new lock names, so a package left behind at an older version is re-fetched instead of being counted as present. A downgrade works the same way — the versions have to match, not merely be close enough.

What counts as "already installed" comes from a record fglpkg writes itself, `.fglpkg/packages/<name>/.fglpkg-installed`, naming the version it installed. The package's own `fglpkg.json` is deliberately *not* the source: it describes what the publisher built, which is not the same question, and some artifacts cannot answer it at all — a zip may ship no root manifest, and on Artifactory the version comes from the folder path, so a re-upload can leave the zip naming an older one. The record is written before extraction begins and marked complete only once every file is in place, so a run killed part-way leaves a package that correctly reads as *not* installed, even though a half-extracted directory can already contain a plausible-looking `fglpkg.json`.

A store installed by an earlier fglpkg carries no such record. Those keep working — fglpkg falls back to the package's manifest, so upgrading does not re-download your whole store or break an offline replay — and each package picks up a proper record the next time it is installed.

To re-resolve all dependencies to their latest compatible versions (ignoring the lock file):

```bash
fglpkg update
```

`update` re-resolves everything or nothing: it takes no package argument, and a package name is refused, so `fglpkg update fglunit` is an error rather than a scoped update:

```bash
fglpkg install fglunit@1.0.1        # move one package's constraint
```

That rewrites just that one constraint in `fglpkg.json`. It is not a scoped resolve, though: the install that follows re-resolves the whole graph exactly as `update` does, so any other dependency on a range constraint can move with it. What you are choosing is which constraint changes, not how much of the graph is reconsidered.

This rewrites `fglpkg-lock.json` with whatever versions the registry now resolves to, and re-installs anything that changed — BDL packages, Java JARs, and webcomponent packages alike. Whenever an install has work to do, webcomponent bundles are re-extracted rather than skipped (there's no "already installed, skip" fast path for them like there is for BDL packages), so an `update` that picks up a new webcomponent version reliably overwrites the old files in `.fglpkg/webcomponents/<COMPONENTTYPE>/`, and files the new version no longer ships are removed with it. See [Publishing an Update](#publishing-an-update) for the publisher side of this flow.

A pulled commit that bumps *only* a web component is picked up by plain `fglpkg install`, the same as a BDL package. An installed web component leaves no manifest behind — the publisher's is deliberately not extracted, since several widgets would collide on it — so fglpkg records the version it installed in `.fglpkg/webcomponent-owners.json` and compares against that. A store written by an older fglpkg has no such record, so its web components re-extract once on the first install after the upgrade and are a no-op from then on.

### Reproducible Installs for CI (`--frozen`)

`fglpkg install --frozen` refuses to re-resolve: if `fglpkg-lock.json` is missing, or disagrees with `fglpkg.json`, it fails instead of quietly resolving to versions nobody reviewed.

```bash
fglpkg install --frozen --production
```

```
$ fglpkg install --frozen
--frozen: fglpkg-lock.json is out of date with fglpkg.json — dependency "poiapi" was removed from dependencies.
  Run 'fglpkg install' (or 'fglpkg update') and commit the updated lock.
```

It checks the committed lock against the manifest only — nothing needs to be installed yet, which is exactly the fresh-checkout case. `--frozen` cannot be combined with a package argument or `--force` (both require re-resolving), and is not valid for `update`, whose whole purpose is to move the lock.

On a checkout that still carries the pre-rename `fglpkg.lock` (and no `fglpkg-lock.json` yet), `--frozen` fails and points you at migration rather than migrating silently — it never rewrites the working tree. Run a plain `fglpkg install` (or `fglpkg update`) once to rename the lock to `fglpkg-lock.json` and commit it, then `--frozen` works in CI. See [Migrating from the old name](#lock-files).

### Listing Installed Dependencies

`fglpkg list` prints the installed dependency tree. At every level, Genero packages and webcomponents come first, then the Java JARs they pull in:

```bash
$ fglpkg list
myproject@1.0.0

├─ poiapi@1.6.5
│  ├─ myutils@1.0.0
│  │  └─ com.google.guava:guava  32.1.3-jre
│  ├─ org.apache.poi:poi  5.5.1
│  └─ org.apache.xmlbeans:xmlbeans  5.3.0
├─ chart-widget@2.0.0 (webcomponent)
├─ testkit@1.0.0 (dev)
│  └─ myutils@1.0.0 (*)
└─ com.google.code.gson:gson  2.10.1

3 packages, 1 webcomponent, 3 JARs.
(*) subtree already shown above
```

The top level is what your `fglpkg.json` declares; everything nested below it came in transitively. `(dev)` and `(optional)` mark the scope a dependency was installed under, `(webcomponent)` marks a webcomponent package, and a subtree already shown further up collapses to a `(*)` leaf rather than being repeated.

Where the tree comes from matters when the output surprises you:

- **Package parentage is exact.** It is read from the `requiredBy` fields in `fglpkg-lock.json`, recorded during resolution. Your own project is stored there as the marker `"<root>"`, which is why the top level of the tree is everything your `fglpkg.json` declares; the heading above it is your project's own name and version.
- **JAR parentage is reconstructed.** The lock does not record which package asked for a JAR, so `list` reads the bundled `fglpkg.json` of each installed package to find out (see [Working with Java JARs](#working-with-java-jars)). A JAR that no installed manifest declares is shown at the top level — including a JAR whose declaring package has no manifest on disk.
- **JARs never have children.** fglpkg does no transitive POM resolution, so a JAR is always a leaf. A package that needs ten JARs lists all ten itself.

Flags:

| Flag | Effect |
|---|---|
| `--flat` | One line per installed package, then the installed JAR files — the pre-tree output, with no parentage |
| `--depth <n>` | Show only the first `n` levels (`0`, the default, means unlimited). The counts still reflect everything rendered |
| `--local`, `--global` | Force the project store (`.fglpkg/`) or the global one (default `~/.fglpkg/`; relocatable via `FGLPKG_GLOBAL_DIR`) |

**In a project**, the tree's package parentage comes from `fglpkg-lock.json`. Without a lock in the current directory, `list` falls back to `--flat` and says why:

```bash
$ fglpkg list
Installed packages:
  poiapi                         1.6.5

Installed JARs:
  poi-5.5.1.jar

(no fglpkg-lock.json — run 'fglpkg install' to see the dependency tree)
```

**In the global store** (`--global`) there is no lock — a lock lives beside a project's `fglpkg.json`, and the shared store has none. `list --global` instead reconstructs the tree from the bundled `fglpkg.json` of every installed package, printing a **forest**: each package that nothing else depends on is the root of its own subtree.

```bash
$ fglpkg list --global
Global packages — /opt/fourjs/fgl/fglpkg

├─ fgl-log4j@1.1.4
│  └─ org.apache.logging.log4j:log4j-core  2.26.1
└─ poiapi@1.6.5
   ├─ org.apache.poi:poi  5.5.1
   └─ org.apache.xmlbeans:xmlbeans  5.3.0

2 packages, 3 JARs.
```

Because the global store installs each package's *own* declared JARs — there is no cross-package resolution picking one shared version — the same coordinate can legitimately appear at two versions under two different packages, and both are shown. A dependency a package declares under `optionalDependencies` is tagged `(optional)`, just as in the local tree. Only BDL packages and the JARs they declare appear in the forest; for the raw on-disk package and JAR listing, use `fglpkg list --global --flat`. (A webcomponent installed globally extracts into a shared tree with no per-package manifest, so it is not listed by either mode.)

### Searching the Registry

`fglpkg search` annotates every result with its compatibility against the Genero version
you are running. The version is detected automatically (honoring `FGLPKG_GENERO_VERSION`)
and can be overridden with `--genero <version>`. The marker is advisory — nothing is hidden
or reordered:

- `✓` — the package's latest version runs on your Genero version
- `✗` — it does not
- `?` — unknown: the registry reports nothing to judge by, or no Genero version could be resolved

```bash
$ fglpkg search json
Results for "json" (Genero 4.01):
  NAME                           VERSION      GENERO       ?  DESCRIPTION
  ----                           -------      ------       -  -----------
  jsonutils                      2.0.1        ^4.0.0       ✓  JSON utility functions for BDL
  legacyjson                     1.4.0        ^3.0.0       ✗  JSON helpers for Genero 3
  jsonfast                       1.1.0        4, 5, 6      ✓  no constraint declared
  jsonmodern                     3.0.0        5, 6         ✗  no Genero 4 build published
  jsonsteady                     1.4.0*       4, 5, 6      ✓  latest dropped Genero 4
  mystery                        0.9.0        -            ?  nothing to judge by

* shows the newest version that runs on Genero 4.01, not the latest published:
    jsonsteady — latest is 2.0.0, which does not run here; `fglpkg install jsonsteady` gives you 1.4.0.
```

#### Every row describes the version you would get

`fglpkg install <pkg>` does not install the latest version — it installs the newest version that
*runs* on your Genero, stepping down past any that cannot. Search follows the same rule, so a `✓`
is a package `install` will accept and a `✗` is one it will refuse.

That means the VERSION column is not always the latest published version. When search had to step
down to find a version that runs, the version is marked `*` and the latest is named under the
table, as `jsonsteady` is above. Everything else on that row — the GENERO column, the verdict —
describes the marked version too.

A `✗` therefore means *no* version of the package runs here, not merely that the newest one
doesn't. Prereleases are not candidates — `install` resolves `latest` to the newest stable
release, so search does too; a beta that happens to run here will not be offered unless you ask
for it by name.

#### What the GENERO column shows

Two independent things decide whether a version runs on your Genero, and the column shows the one
that **decided this row**:

- **A declared constraint**, like `^4.0.0` — what the publisher wrote in their `fglpkg.json`.
  It is optional, and most publishers leave it out. It is preferred while both signals agree,
  because it carries a minimum patch level that a list of majors cannot express.
- **The builds that exist**, shown as the Genero majors a build was published for — `4, 5, 6`.
  A publisher cannot forget to supply this, since uploading a build is what creates it.

Either can rule a version out. When they disagree — the constraint admits your Genero but no
build exists for it — the builds are what produced the `✗`, so the builds are what you see.

Three other values appear in this column:

- `any` — the package publishes a build that serves every major. Web components ship browser
  assets rather than p-code, and older packages were published as a single build.
- `none` — the registry reports the version's builds, and there are none. Usually a publish that
  did not finish; there is nothing to install.
- Unrecognised build tags are shown verbatim, since fglpkg cannot install them but will not claim
  to know what they are.

`-` means the registry reported neither signal. That is what a secondary (non-GI) repository
reports — those results are never graded and always show `?` — and what the GI registry itself
reported before it began serving the published build list.

Grade against a specific version instead of the detected one:

```bash
$ fglpkg search json --genero 3.20
```

If no Genero version can be detected (no `fglcomp`, no `$FGLDIR`, no override), search still
runs — every result shows `?` and the header explains how to set the version.

When you have [secondary repositories](#secondary-repositories-jfrog-artifactory) configured,
`fglpkg search` fans out to all of them by default. Scope it to a single source with
`--registry <name>` — matching the flag `install`, `update`, and `publish` already accept:

```bash
$ fglpkg search json --registry acme      # only the "acme" registry; results still source-tagged
```

An unknown or unconfigured registry name is a hard error (it lists the configured names), the
same way `install --registry` behaves.

## Publishing a Package

### Package Structure

A publishable package needs a `fglpkg.json` with at least `name` and `version`. The `root` field tells fglpkg where to find the compiled files.

**Example: Simple package (flat directory)**

```
myutils/
├── fglpkg.json
├── strings.42m
└── dates.42m
```

```json
{
  "name": "myutils",
  "version": "1.0.0",
  "description": "String and date utilities for BDL"
}
```

**Example: Fully-qualified package (Java-style directory structure)**

If your package uses a fully-qualified name like `com.fourjs.poiapi`, Genero expects the `.42m` files to live in a matching directory structure. Set `root` to tell fglpkg where to find them:

```
poiapi/
├── fglpkg.json
└── com/
    └── fourjs/
        └── poiapi/
            ├── PoiApi.42m
            └── PoiHelper.42m
```

```json
{
  "name": "poiapi",
  "version": "1.0.0",
  "description": "POI API for Genero BDL",
  "root": "com/fourjs/poiapi",
  "genero": "^4.0.0",
  "dependencies": {
    "java": [
      {
        "groupId": "org.apache.poi",
        "artifactId": "poi",
        "version": "5.2.3"
      }
    ]
  }
}
```

When published, the zip preserves the full directory structure (`com/fourjs/poiapi/PoiApi.42m`). When installed, it extracts to `~/.fglpkg/packages/poiapi/com/fourjs/poiapi/PoiApi.42m`. Since `~/.fglpkg/packages/poiapi` is on the `FGLLDPATH`, Genero resolves `com.fourjs.poiapi` correctly.

**Example: Compiled output under a build directory (`importRoot`)**

Many projects compile into a build-output directory such as `lib/`, so the package files end up at `lib/com/fourjs/fglpkgtest/…`. Publishing that as-is would ship the `lib/` prefix, and `IMPORT FGL com.fourjs.fglpkgtest.*` would not resolve after install. Set `importRoot` to the directory whose *contents* should become the archive root:

```
fglpkgtest/
├── fglpkg.json
├── dist/
│   └── app.4st
└── lib/
    └── com/
        └── fourjs/
            └── fglpkgtest/
                ├── ModuleA.42m
                └── ModuleB.42m
```

```json
{
  "name": "fglpkgtest",
  "version": "1.0.0",
  "root": "lib/com/fourjs/fglpkgtest",
  "importRoot": "lib",
  "files": ["*.42m"],
  "include": ["dist/app.4st"]
}
```

With `importRoot: "lib"`, packaged files are stored relative to `lib/`, so `lib/com/fourjs/fglpkgtest/ModuleA.42m` ships as `com/fourjs/fglpkgtest/ModuleA.42m` — the `lib/` prefix is stripped and imports resolve after install. Set `root` to the directory that directly holds your program modules (`fglpkg run` relies on it); `importRoot` must be a prefix of `root`.

Use `include` for loose files that live outside `importRoot` but should sit at the archive root: each listed file is copied to the top of the archive under its **basename** (so `dist/app.4st` ships as `app.4st`). A file that must be namespaced (`com/fourjs/…`) belongs under `importRoot` in the source, not in `include`.

### File Selection

By default, fglpkg collects files matching `*.42m`, `*.42f`, and `*.sch`. To customize this, use the `files` field:

```json
{
  "files": ["*.42m", "*.42f", "*.sch", "*.str"]
}
```

Patterns come in two forms:

- **No slash** (e.g. `*.42m`) — matched against each file's **basename**, at any depth under `root`. This is the common case.
- **Contains a slash** (e.g. `tests/*.4gl`, `com/**/*.42m`) — **path-scoped**, matched against the file's path **relative to `root`**. `*` matches within a single directory segment; `**` spans any number of segments. A leading `/` is allowed and means the same thing (anchored at `root`).

So with `"root": "com/fourjs/ai/fgl_ai_sdk"`, a `"files": ["*.42m", "tests/*.4gl"]` ships every compiled module plus only the `.4gl` sources under `tests/` — the library `.4gl` at the package root is left out, with no `.fglpkgignore` needed.

> **Note:** `files` path-patterns are relative to `root` (your BDL source base). This differs from [`.fglpkgignore`](#excluding-files-with-fglpkgignore), whose patterns are relative to the **project root**. Keep that in mind when the same file needs to line up across both.

<a id="profile"></a>
### Shipping Configuration (`profile`)

A package can ship Genero configuration files and have consumers pick them up automatically. List them
in `profile`, as paths relative to `root`:

```json
{
  "name": "poiapi",
  "version": "1.0.0",
  "files": ["*.42m", "*.42f"],
  "profile": ["profiles/poiapi.4gp"]
}
```

After install, `fglpkg env` puts each shipped file on `FGLPROFILE`:

```
export FGLPROFILE=/home/you/proj/.fglpkg/packages/poiapi/profiles/poiapi.4gp"${FGLPROFILE:+:$FGLPROFILE}"
```

Things to know:

- These are **file paths**, not glob patterns and not directories — `FGLPROFILE` is a list of files.
- Declared files are **always packed**, even when your `files` globs don't match them (the defaults
  never would) and even when `.fglpkgignore` would exclude them. Same rule as [`bin`](#distributable-scripts):
  a declared profile that never reaches the archive is a silently broken package. A declared file that
  doesn't exist is a **pack error**, not a silent omission.
- Genero applies `FGLPROFILE` entries **left to right, last one winning**. fglpkg lists package
  profiles *before* any existing value, so a project- or user-level profile still overrides a
  package's defaults.
- The path is rewritten to its archive-relative form when the package is published, so `importRoot`
  stripping is handled for you.
- If a declared profile is missing from an installed package, `fglpkg env` skips it and says so on
  stderr rather than emitting a dangling path.

### Excluding Files with `.fglpkgignore`

Place a `.fglpkgignore` file in the project root to subtract files from the inclusion set computed by `files`/`docs`. The syntax is a small subset of `.gitignore`:

```
# comments start with #
*.bak           # exclude any .bak file at any depth
build/          # trailing slash → directory-only
/scratch        # leading slash → anchored to project root
docs/internal.md
!docs/internal-public.md   # ! re-includes a previously excluded path
```

Notes:
- Patterns are evaluated in file order; the last matching rule wins.
- Files declared in the manifest's `bin` field are always included, even if they match an ignore pattern — dropping a declared script would silently break the package.
- `fglpkg.json` is always included.

### Publishing

Publishing requires a registry account — there is **no GitHub or per-repository setup**. The registry stores package artifacts itself (in R2-backed object storage). Authenticate once:

```bash
fglpkg login                 # opens a browser for OAuth (code + PKCE)
# or, for CI / headless machines:
fglpkg login --token <PAT>   # store a Personal Access Token
```

Credentials are saved to `~/.fglpkg/credentials.json` and refreshed automatically. Then, from the package directory:

```bash
fglpkg publish --registry gi  # name the target (see "Where publish sends it" below)
fglpkg publish --dry-run      # preview every call without touching the network
fglpkg publish --force        # re-upload a still-pending/rejected variant (approved is immutable — bump)
```

**Where `publish` sends it.** The target is resolved from `--registry`, then `FGLPKG_PUBLISH_REGISTRY`, then the project's `defaultRegistry`, then the global one. With **none** of them set, `publish` falls back to the public Genero Intelligence registry at `https://service.generointelligence.ai` — which is shared by every partner, and from which a submitted version **cannot be withdrawn from the command line**. That fallback is never taken silently:

- at an interactive terminal, `publish` names the package and the target and asks; answering no (the default) uploads nothing;
- under `--ci`, or with no terminal, it **fails** and tells you how to name a target;
- `--dry-run` is not blocked — it uploads nothing by definition — but it warns, so a rehearsal still tells you where the real run would go.

Pass `--registry gi` to choose the public registry deliberately, or set your own target once:

```bash
fglpkg registry add acme https://artifactory.acme.example/artifactory/GeneroBDL --publish-default
```

`fglpkg registry list` marks the effective target in its `DEFAULT` column; a trailing `*` (`publish*`) means the built-in fallback rather than a configured default. `publish` asks before using that fallback when it is the public service; with `FGLPKG_REGISTRY` pointing at your own GI registry it does not, because the target was already chosen. The consuming commands — `install`, `search`, `info`, `outdated` — keep their silent fallback to GI, because reading from it discloses nothing.

If `FGLPKG_REGISTRY` points `gi` at your own on-premise registry, the fallback is not the public service and `publish` does not ask.

**Empty-package guard.** If the staged archive would contain no asset — nothing but `fglpkg.json` and files matched by `docs` — `publish` refuses it with an actionable message (a common symptom of a `files` pattern that matches nothing). Any real content counts as an asset: BDL modules, `bin` scripts, a `webcomponents/` tree (html/js/css), `include` files, or a `profile`. Run `fglpkg pack --list` first to see exactly what would ship; it flags the empty case too. Pass `--allow-empty` to publish anyway (e.g. a docs-only placeholder).

Publishing is **additive and reviewed**: a freshly published version is marked *pending* and only becomes installable once a registry administrator approves it.

The publish flow:
1. Builds a zip from the directory given by `root` (or `.`), collecting files matching `files` (default `*.42m`, `*.42f`, `*.sch`) plus declared `bin` scripts and `docs`, and SHA256s it.
2. `POST /registry/packages` — creates the package on first publish. A `409` is fine **when the slug is already yours** (an ordinary republish); if another account owns it, publish stops with a clear error rather than pushing a version onto a slug you may not own. New packages carry the manifest's `visibility` (`public` by default; set `"visibility": "private"` to restrict).
3. `POST /registry/packages/:slug/versions` — creates the version and attaches its changelog (see below).
4. `PUT …/versions/:version/artifacts/:variant` — streams the zip; the registry stores it and records size + checksum.
5. `POST …/versions/:version/submit` — submits the version for admin review.

**Re-publishing a variant.** By default `publish` refuses to overwrite a variant (a version + Genero major) that already exists. If that version is still *pending* or was *rejected*, `--force` re-uploads it in place (the artifact PUT carries `?force=1`). An **approved** variant is immutable: `--force` cannot overwrite it and publish tells you to bump the version instead.

Authentication uses the OAuth/PAT bearer from `fglpkg login` (or `FGLPKG_TOKEN` in CI). No GitHub token is involved.

### Publishing an Update

To publish a new version of a package you own:

```bash
fglpkg bump patch    # or minor | major | prerelease | <semver>
fglpkg publish
```

`fglpkg bump` bumps the `version` field in `fglpkg.json` (`patch` takes `1.2.3` → `1.2.4`, etc.) and prints a suggested `git tag` command; pass `--git` to have it create the tag for you automatically. If a `fglpkg-lock.json` is present, `bump` also updates its recorded root version to match (and stages it in the same commit under `--git`), so `fglpkg list` and `fglpkg sbom` stay in step without a re-install. (`fglpkg version` is separate — it only prints the fglpkg tool version.) Publishing then works exactly like a first release — the CLI picks up the new version from the manifest. This is the same two-command flow regardless of package kind (BDL, JAR-bearing, or pure webcomponent).

**Consumers do not pick up the new version automatically.** Once a project has a `fglpkg-lock.json`, plain `fglpkg install` is a no-op if `fglpkg.json` hasn't changed — it validates the lock against what's on disk and prints `Lock file is up to date... Nothing to install`, even when a newer version satisfying the existing constraint (e.g. `^1.0.0`) now exists on the registry. To fetch it, run:

```bash
fglpkg update
```

in the consuming project. See [Updating Dependencies](#updating-dependencies) for what this does.

### Version Changelog

Each published version can carry a changelog that the registry stores and the
portals display. Publish resolves it in this order:

1. `--changelog "<text>"` — inline text, useful in CI.
2. **Automatic** (default): a `CHANGELOG.md` in the project root, in
   [Keep a Changelog](https://keepachangelog.com) format. Publish sends only the
   section whose heading names the version being published:

   ```markdown
   ## [1.2.0] - 2026-07-13

   ### Added
   - The thing you added.

   ## [1.1.0] - 2026-06-01
   - Older entry (not sent when publishing 1.2.0).
   ```

Headings may be bracketed (`## [1.2.0]`) or bare (`## 1.2.0`), with an optional
`v` prefix and a trailing ` - date`. Only the entry for the version being
published is sent — not the whole history.

If `CHANGELOG.md` exists but has no entry for the version, publish prints a
warning and sends an empty changelog (it does not block the publish). Use
`fglpkg publish --dry-run` to preview the resolved changelog size before pushing.

### Genero Version Variants

Genero BDL compiled modules (`.42m` files) are not compatible across major versions — a module compiled with Genero 4.x cannot be loaded by the Genero 6.x runtime. fglpkg handles this with **platform variants**: each package version can have multiple builds, one per Genero major version.

#### Publishing variants

When you run `fglpkg publish`, it automatically detects your local Genero version and uploads the zip as a variant. For example, on a Genero 4.x machine:

```
$ fglpkg publish
Publishing poiapi@1.0.0 (Genero 4 variant) to https://service.generointelligence.ai...
  Package zip: 4096 bytes (SHA256: abc123...)
  Uploaded variant: poiapi-1.0.0-genero4.zip
✓ Published poiapi@1.0.0 (submitted for review)
```

To publish for another Genero version, run the same command on a machine with that version installed:

```bash
# On a Genero 6.x machine
fglpkg publish
```

Both variants live under the same version (`1.0.0`) on the registry as separate artifacts. Publishing a second variant for an existing version is additive and does not require bumping the version.

#### Installing the correct variant

When you run `fglpkg install`, the resolver automatically detects your local Genero version and selects the matching variant. If no variant exists for your Genero version, the install fails with an error listing the available variants.

```
$ fglpkg install
Resolving dependency graph (Genero 4.01.12)...
  → poiapi@1.0.0 (genero4 variant)
✓ poiapi@1.0.0
```

**Which variants a version publishes also decides which version you get.** A package does not have to ship every variant for every release — an author may publish a new version built only for the newest Genero. Version selection therefore skips any version with no build for your Genero, and picks the newest one that has it:

```
fglunit 1.0.1  → genero6 only
fglunit 1.0.0  → genero4, genero5, genero6
```

On Genero 6, `fglunit ^1.0.0` resolves to `1.0.1`; on Genero 4 or 5 it resolves to `1.0.0`, because `1.0.1` has nothing to install. This is independent of the optional `genero` constraint a package may declare — the two are checked separately, and most packages declare no constraint at all.

If no version has a build for your Genero, the error names what each version does publish, so you can tell whether to upgrade Genero or ask the author for a build:

```
$ fglpkg install odatalib
Resolving odatalib@latest (Genero 4.01.12)...
failed to resolve odatalib@latest: no version of "odatalib" satisfying "latest"
has a build for Genero 4 (1.2.0 has builds for Genero 5, 6)
```

`fglpkg outdated` applies the same rule, so its **Wanted** and **Latest** columns only name versions `fglpkg update` could actually install on your Genero. `fglpkg info` still describes any version — its **Variants** line shows which Genero majors it has builds for.

An Artifactory repository does not report variants when it lists versions, so a version there can only be checked once it is chosen. fglpkg therefore tries the newest version first and **steps down to the next one** when the chosen version turns out to have no build for your Genero, so you still get the newest release that can actually run. Only when no version has a build does the install fail, naming what each one does publish. Note that `fglpkg outdated` cannot apply the rule for an Artifactory package, since it reads the version list alone — its **Latest** column may name a version that `update` will step past.

#### Lock file and Genero changes

The lock file records which Genero major version was used during resolution. If you switch to a different Genero major version, run `fglpkg update` to re-resolve and select the correct variants. Plain `fglpkg install` only **warns** about the mismatch and keeps the locked variants — it does not re-resolve for a Genero change.

**Lock files written by fglpkg 4.2.8 or earlier on Genero 4 or 5** may lock a version that has no build for that Genero — for example `fglunit@1.0.1`, whose only build is `genero6`. Plain `fglpkg install` keeps installing that build from the lock file, and `fglpkg audit signatures` reports `signature does not match` for it, even though the artifact is genuine. Run `fglpkg update` once to re-resolve to a version that has a build for your Genero, then commit the updated lock file.

### Genero Version Constraints

Use the `genero` field to declare which Genero BDL versions your package supports:

```json
{
  "genero": "^4.0.0"
}
```

Supported constraint syntax:
- `^1.0.0` — compatible with 1.x.x (>=1.0.0, <2.0.0)
- `~1.2.0` — patch-level changes (>=1.2.0, <1.3.0)
- `>=3.20.0 <5.0.0` — explicit range
- `^3.20.0 || ^4.0.0` — multiple ranges
- `*` or omit — compatible with any version

## Validating with `fglpkg lint`

`fglpkg lint` (alias `fglpkg check`) validates `fglpkg.json` and the package it would produce, printing an errors-and-warnings report. It exits non-zero when it finds any error, so it can gate CI:

```bash
fglpkg lint
fglpkg check          # same command
fglpkg lint --consumer   # check a project manifest, not a package
```

The same validation runs automatically inside `fglpkg pack` and `fglpkg publish`, so these problems cannot be skipped there — errors block the build, while warnings are printed loudly but do not stop it on their own.

What it reports, among others:

- a `version` that is **not valid semver** (error — `pack` and `publish` refuse it)
- an fgl dependency whose **version constraint cannot be parsed** (error). In `dependencies` and `optionalDependencies` the constraint is published, so the failure lands on whoever installs the package rather than on its author; `devDependencies` are stripped from the published manifest, so a bad one there only breaks your own `install`. An unparseable **optional** constraint is an error here even though `install` merely skips the dependency with a warning — otherwise a typo silently switches it off for every consumer
- a `files` or `docs` glob that matches **no files** (warning)
- a declared `program` with **no matching staged `.42m`** module (warning)
- a package that would publish with **no assets** — nothing but `fglpkg.json` and files matched only by `docs` (warning; `fglpkg publish` refuses it unless `--allow-empty`)
- **BDL source under `root` that no `files` pattern staged**, so the package would ship no BDL at all (error — usually a wrong `root` / `files`)
- **missing publish metadata** — description, license, repository, author (warnings)

### Checking a project manifest: `--consumer`

The checks above judge an `fglpkg.json` as a **package to publish**. A *project* (consumer) manifest — the `fglpkg.json` of a directory that only installs packages — is a different thing, and a plain `fglpkg lint` is the wrong tool for it: in a directory that holds BDL sources it reports the dropped-BDL **error**, plus warnings for the missing description, repository and author, none of which a project owes anybody.

`fglpkg lint --consumer` checks what such a file can actually get wrong and skips the rest:

| Checked | Skipped |
| --- | --- |
| manifest structure and field types | staged BDL, `files` / `docs` globs |
| `version` format | `programs` resolution |
| fgl dependency constraints | the empty-package check |
| `registries` routing and `mavenMirror` | publish metadata, keywords, `profile` |

**`name` and `version` are still required**, and `version` must still be semver: `--consumer` relaxes what a manifest must *contain* to be a good package, not the structural checks every `fglpkg.json` passes. `fglpkg init` always writes both, so this only bites a hand-written project manifest — which `install`, `env` and `list` accept without either, so a `--consumer` gate in CI is stricter than the commands that read the file.

It builds nothing, so it is also the fast check. Use it after hand-editing a project's dependencies:

```bash
$ fglpkg lint --consumer
✓ fglpkg.json looks good
```

`--consumer` is an opt-in: a plain `fglpkg lint` is unchanged and still applies every package check.

## Deprecating & Relocating Packages

`fglpkg deprecate` marks a published version — or a whole package — as deprecated, following the **npm model**: the deprecated version stays **fully installable and listed**; consumers just get a non-fatal warning, optionally pointing at a successor. This is also how a **rename or relocation** is expressed — there is no separate `rename`/`migrate` command.

Deprecation is an **owner-only** action and requires login.

```bash
# Deprecate one version with a message
fglpkg deprecate chart-3d@1.2.3 "security fix in 1.2.4; please upgrade"

# Rename / relocate — message auto-fills to "chart-3d has moved to chart-3d-ng"
fglpkg deprecate chart-3d@1.2.3 --moved-to chart-3d-ng

# Relocate the whole package (all versions), pinning a successor version
fglpkg deprecate chart-3d --moved-to chart-3d-ng@2.0.0

# Lift a deprecation
fglpkg deprecate chart-3d@1.2.3 --undo
```

- A bare `<pkg>` (no `@version`) targets the whole package; `<pkg>@<version>` targets one version.
- A message is required unless `--moved-to` is given (which auto-fills one).
- `--message <text>` is an alternative to the positional message; `--json` prints a machine-readable result.
- Re-running `deprecate` edits the existing message/successor (it is idempotent).

Deprecation is **advisory, not withdrawal**: it never hides or un-lists the package and never renames the slug in place — it records a pointer to a separately-published successor. What consumers see:

- **`install` / `update`** — a `warning:` line for each deprecated resolved dependency (including transitive ones), with a `→ consider: fglpkg install <successor>` hint when a successor is set. The install still succeeds; deprecation never blocks it. (Warnings fire on a fresh resolve, not on a lock-file-only reinstall.)
- **`info`** — a `Deprecated:` / `Moved to:` block under the header.
- **`outdated`** — a `deprecated → <successor>` note for any installed dependency that is deprecated.

## Running BDL Programs

Packages can declare runnable BDL programs — modules that contain a `MAIN` block. These are listed in the `programs` field of `fglpkg.json`:

```json
{
  "name": "poiapi",
  "version": "1.0.0",
  "root": "com/fourjs/poiapi",
  "programs": ["PoiConvert", "PoiMerge"]
}
```

### Running a program

```bash
fglpkg bdl poiapi PoiConvert input.xlsx output.pdf
```

This:
1. Finds the `poiapi` package in installed packages (local first, then global)
2. Verifies `PoiConvert` is declared in the package's `programs` list
3. Derives the working directory from the package's `root` field (`com/fourjs/poiapi/`)
4. Sets up `FGLLDPATH` and `CLASSPATH` with all installed packages
5. Runs `fglrun PoiConvert input.xlsx output.pdf` from that directory

All arguments after the module name are passed through to `fglrun`.

### Listing available programs

```bash
$ fglpkg bdl --list
Available BDL programs:
  PROGRAM                   PACKAGE                   SOURCE
  -------                   -------                   ------
  PoiConvert                poiapi                    local
  PoiMerge                  poiapi                    local
```

### Requirements

- Genero BDL must be installed (`fglrun` on `PATH` or `$FGLDIR` set)
- The package must be installed (`fglpkg install`)
- The module must be declared in the package's `programs` list
- The `.42m` file must exist in the package's `root` directory

## Working with Java JARs

Genero BDL can call Java code, so fglpkg also manages JAR dependencies. Declare them using Maven coordinates:

```json
{
  "dependencies": {
    "java": [
      {
        "groupId": "com.google.code.gson",
        "artifactId": "gson",
        "version": "2.10.1"
      },
      {
        "groupId": "org.apache.poi",
        "artifactId": "poi",
        "version": "5.2.3",
        "checksum": "abc123..."
      }
    ]
  }
}
```

### Optional JAR Fields

| Field | Description |
|---|---|
| `checksum` | SHA256 hex digest for integrity verification (optional, Maven Central is trusted by default) |
| `jar` | Override the JAR filename (default: `artifactId-version.jar`) |
| `url` | Override the download URL entirely for this one JAR (default: the configured Maven mirror, else Maven Central). To route *all* JARs through a mirror, use the top-level `mavenMirror` instead — see below. |

JARs are downloaded to `~/.fglpkg/jars/` (or a project's `.fglpkg/jars/`).

### The `.classpath.jar` anchor

`fglpkg env` does **not** put each JAR's path on `CLASSPATH`. Instead it generates a single anchor jar
per scope — `.fglpkg/jars/.classpath.jar` (and `~/.fglpkg/jars/.classpath.jar`) — an otherwise-empty jar
whose `META-INF/MANIFEST.MF` declares a `Class-Path:` listing every real JAR in that directory by bare
filename. `CLASSPATH` carries only that one anchor path.

Why an anchor jar rather than the JARs themselves or a `dir/*` wildcard:

- **It works under `fglrun`.** `fglrun` embeds its JVM through JNI and bypasses the `java` launcher, so
  launcher-level classpath wildcards (`dir/*`) resolve nothing. A jar manifest's `Class-Path` is a
  classloader-level feature (honored by `URLClassLoader` itself), so it works identically under JNI.
- **`CLASSPATH` stays short and constant** — one path per scope no matter how many JARs are installed,
  which matters for the ~32 KB Windows environment-block cap.
- **The jars directory is relocatable** — manifest entries are bare filenames, so moving `.fglpkg/jars/`
  needs no regeneration.

The anchor is (re)written on every `install`, `remove`, and `update`, so it can never go stale against
the directory's contents; delete it and any of those commands regenerates it. `fglpkg env` itself never
writes it — it only references it, and warns on stderr if JARs are present but the anchor is missing.

### Routing JARs through an internal Maven mirror

By default JARs come from public Maven Central. In environments where nothing may
be pulled from a public source, point fglpkg at an internal Maven repository (for
example a JFrog Artifactory Maven *remote* or *virtual* repo) with the top-level
`mavenMirror` block:

```json
{
  "mavenMirror": {
    "url": "https://artifactory.acme.example/artifactory/libs-release",
    "auth": "bearer"
  }
}
```

Because an Artifactory Maven repo serves the standard Maven2 layout, only the base
URL changes — the coordinates resolve to the same per-JAR path. `gson` above is
fetched from
`…/artifactory/libs-release/com/google/code/gson/gson/2.10.1/gson-2.10.1.jar`.

- **Credentials stay separate.** `mavenMirror` holds no secrets, and there is no
  per-URL login. Authenticate the mirror through a [registry](#secondary-repositories-jfrog-artifactory):
  declare the Artifactory base (a URL that is a prefix of the mirror, e.g.
  `https://artifactory.acme.example/artifactory`) in `registries` and run
  `fglpkg login --registry <name> --token <access-token>`. That credential is
  matched onto the mirror by URL prefix and applied to JAR downloads
  automatically. An auth failure (401/403) is a hard error, not a silent miss.
- **Match the schemes.** The mirror's `auth` must match how you logged the
  registry in — `bearer` ↔ `--token`, `basic` ↔ `--user`/`--password`. A
  mismatch yields no headers and falls back to anonymous.
- **Where to declare it** (highest precedence first): a per-dependency `url`
  override → the `FGLPKG_MAVEN_URL` environment variable (URL only) → the
  committed project `fglpkg.json` (team-shared) → the per-user
  `~/.fglpkg/config.json` → Maven Central when none is set. The resolved URL is
  pinned in `fglpkg-lock.json`, so a change takes effect on the next `fglpkg update`
  (or an `install` that alters the dependency set), not on a locked `install`.
- Committing `mavenMirror` plus its `registries` entry to `fglpkg.json` gives
  teammates a "clone → `login --registry` → install just works" flow without
  re-declaring the mirror.

## Webcomponent Packages

A webcomponent package ships a Genero `COMPONENTTYPE` — an html/css/js bundle that a form references with `WEBCOMPONENT … COMPONENTTYPE = "<name>"`. Webcomponent bundles install to `.fglpkg/webcomponents/<COMPONENTTYPE>/` so they coexist with BDL packages (`.fglpkg/packages/`) and Java JARs (`.fglpkg/jars/`) without colliding.

A manifest can declare `webcomponents` **alone** (a pure-WC package) or **alongside BDL fields** (a mixed package — a BDL wrapper that ships with its companion webcomponent in a single artifact). The variant tag is picked automatically from what the manifest declares:

| Manifest contains | Variant tag | When to use |
|---|---|---|
| Only `webcomponents` | `webcomponent` | A self-contained widget that needs no BDL helper (themes, pure UI bundles) |
| `webcomponents` + BDL fields (`programs`, `files`, `main`, etc.) | `genero<N>` | A widget paired with a BDL convenience wrapper so consumers can just `IMPORT FGL chart_3d` |
| BDL fields only | `genero<N>` | Classic BDL library |

### Creating a webcomponent package

```bash
mkdir mywidget
cd mywidget
fglpkg init --template webcomponent
```

The template scaffolds a pure-WC starter:

```
mywidget/
├── fglpkg.json                 # webcomponents: ["MyWidget"]
├── README.md
├── .gitignore
└── webcomponents/
    └── MyWidget/
        ├── MyWidget.html       # required entry point
        ├── MyWidget.css
        └── MyWidget.js         # demo gICAPI handshake
```

Rename `MyWidget` to your `COMPONENTTYPE`, update the `webcomponents` array in `fglpkg.json` to match, and fill in the HTML/CSS/JS. One package can ship multiple components — add more `webcomponents/<NAME>/` directories and list each name.

### Pairing a webcomponent with a BDL wrapper

A common pattern is to ship a small BDL module that wraps the gICAPI plumbing, so callers just `IMPORT FGL chart_3d` and call a typed function like `chart_3d.show(data STRING)` instead of writing raw `WEBCOMPONENT` form code. Drop the BDL source into the project root and add the BDL fields to the same manifest:

```
mywidget/
├── fglpkg.json                 # webcomponents + programs
├── README.md
├── ChartHelper.4gl             # BDL wrapper module
└── webcomponents/
    └── 3DChart/
        ├── 3DChart.html
        ├── 3DChart.css
        └── 3DChart.js
```

```json
{
  "name": "chart-3d",
  "version": "1.0.0",
  "description": "BDL wrapper + 3D chart webcomponent",
  "license": "MIT",
  "repository": "https://github.com/example/chart-3d",
  "programs": ["ChartHelper"],
  "webcomponents": ["3DChart"],
  "dependencies": { "fgl": {} }
}
```

A `fglpkg publish` of this mixed manifest uploads a single `genero<N>` artifact per Genero major your machine targets (the BDL bits are version-specific; the WC rides along unchanged). On install, the BDL files land under `.fglpkg/packages/chart-3d/` and the `3DChart/` bundle lands under `.fglpkg/webcomponents/3DChart/` — consumers get both halves from one `fglpkg install`.

### Manifest fields

**Pure webcomponent (no BDL helper):**

```json
{
  "name": "chart-3d",
  "version": "1.0.0",
  "description": "3D chart widget for Genero forms",
  "license": "MIT",
  "repository": "https://github.com/4js-mikefolcher/chart-3d",
  "webcomponents": ["3DChart"],
  "dependencies": {
    "fgl": {
      "wc-theme-base": "^1.0.0"
    }
  }
}
```

Notes:
- `webcomponents` is a list of `COMPONENTTYPE` names. Each must match `^[A-Za-z0-9][A-Za-z0-9_-]*$` (digit-leading names like `3DChart` are valid).
- Mix `webcomponents` with `programs`, `main`, `files`, `bin`, `root`, or `dependencies.java` freely — fglpkg derives the package's variant tag from what's actually declared.
- The legacy `"type": "webcomponent"` field is accepted but ignored. New manifests should omit it.

### Publishing

```bash
fglpkg login           # once, OAuth in the browser (or use FGLPKG_TOKEN)
fglpkg pack --list     # preview the zip contents before pushing
fglpkg publish --dry-run
fglpkg publish --registry gi   # name the target; see "Where publish sends it"
```

The publish flow picks the variant automatically — `webcomponent` for pure-WC packages, `genero<N>` for mixed or pure-BDL. In both cases the in-zip layout has the `webcomponents/` prefix stripped — so a source file at `webcomponents/3DChart/3DChart.html` is stored as `3DChart/3DChart.html` in the artifact, ready to drop into the consumer's install directory.

### Consuming a webcomponent package

```bash
# In the consuming project
fglpkg install chart-3d
eval "$(fglpkg env)"
```

`fglpkg install` extracts each `<COMPONENTTYPE>/` directory directly into `.fglpkg/webcomponents/`, so:

```
yourproject/
└── .fglpkg/
    └── webcomponents/
        └── 3DChart/
            ├── 3DChart.html
            ├── 3DChart.css
            └── 3DChart.js
```

Then reference the component from a form just like a built-in one:

```
WEBCOMPONENT wc = FORMONLY.mychart,
    COMPONENTTYPE = "3DChart";
```

### Changing an installed widget's version

`fglpkg install <widget>@<version>` moves an installed widget to another version, up or down. Files the new version no longer ships are removed with it, so nothing lingers on `FGLIMAGEPATH` from the version you replaced.

This matters most for widgets that ship files *outside* their `<COMPONENTTYPE>/` directory — a BDL wrapper under `com/`, examples, documentation. Those land next to every other package's files in `.fglpkg/webcomponents/`, and fglpkg tracks which package installed each one (in `.fglpkg/webcomponent-owners.json`) so it can tell your widget's own previous files from a genuine collision with somebody else's.

A real collision is still refused, and that refusal is the useful one:

```
failed to install fx-grid: webcomponent install would overwrite 1 file(s)
already installed by another package with different content:
    com/acme/Map.4gl
refusing to clobber — remove the conflicting package first, or have the
packages namespace their shared files (e.g. examples/<pkg>/, docs/<pkg>/)
```

Two different packages writing different content to the same shared path is a packaging problem that only the publishers can fix; fglpkg will not pick a winner. When it happens, nothing is written — and the install leaves your `fglpkg.json` and `fglpkg-lock.json` exactly as it found them, so the project never records a version it did not install.

### Environment wiring

`fglpkg env` adds `.fglpkg/` to `FGLIMAGEPATH` when webcomponents are installed, so Genero's direct-mode loader resolves `<COMPONENTTYPE>` against `.fglpkg/webcomponents/<COMPONENTTYPE>/<COMPONENTTYPE>.html` automatically:

```bash
$ eval "$(fglpkg env)"
$ env | grep FGLIMAGEPATH
FGLIMAGEPATH=/path/to/project/.fglpkg:...
```

Alongside the export, `fglpkg env` prints a hint comment showing the value to add to your GAS application's `.xcf` (fglpkg cannot edit your `.xcf` for you — that's a deployment concern):

```bash
$ fglpkg env --local
export FGLLDPATH=...
export FGLIMAGEPATH=/path/to/project/.fglpkg"${FGLIMAGEPATH:+:$FGLIMAGEPATH}"
# For GAS: add to your .xcf's <WEB_COMPONENT_DIRECTORY>: /path/to/project/.fglpkg/webcomponents
```

### Packaging for GWA with `gwabuildtool`

For Genero Web Applications, webcomponents must be bundled into the GWA artifact at build time. `fglpkg env --gwa` emits one `--webcomponent` flag per installed `COMPONENTTYPE`, suitable for splicing into a `gwabuildtool` invocation:

```bash
$ fglpkg env --gwa
--webcomponent /path/to/project/.fglpkg/webcomponents/3DChart
--webcomponent /path/to/project/.fglpkg/webcomponents/Heatmap

$ gwabuildtool -p . -o build/ $(fglpkg env --gwa)
```

### Install layout summary

| Asset | Install path | Discovered via |
|---|---|---|
| BDL module | `.fglpkg/packages/<name>/` → merged into `.fglpkg/merged/<namespace>/` | `FGLLDPATH` |
| Form / style / action defaults | `.fglpkg/packages/<name>/…` (wherever the package puts it) | `FGLRESOURCEPATH` |
| Database schema | `.fglpkg/packages/<name>/…` | `FGLDBPATH` |
| Image | `.fglpkg/packages/<name>/…` | `FGLIMAGEPATH` |
| Profile / config | `.fglpkg/packages/<name>/…` (declared via `profile`) | `FGLPROFILE` |
| Java JAR | `.fglpkg/jars/<artifact>-<version>.jar` | `CLASSPATH` |
| Webcomponent | `.fglpkg/webcomponents/<COMPONENTTYPE>/` | `FGLIMAGEPATH` (direct mode), `WEB_COMPONENT_DIRECTORY` (GAS), `--webcomponent` flag (GWA) |

Only modules are relocated at install time (into the merged root). Everything else is discovered
in place, in the package's own store directory — which is why that directory stays on the resource
paths even when the merged root has taken it off `FGLLDPATH`.

The lockfile records webcomponent packages under a separate `webcomponents` array, so a fresh `fglpkg install --frozen` from a committed `fglpkg-lock.json` reproduces the install byte-for-byte.

## Distributable Scripts

Packages can ship executable scripts (bash, python, etc.) that consumers can run after installation. Declare them using the `bin` field in `fglpkg.json`:

```json
{
  "name": "dbtools",
  "version": "1.0.0",
  "bin": {
    "db-migrate": "scripts/migrate.sh",
    "db-seed": "scripts/seed.py"
  }
}
```

Each key is the command name and each value is the path to the script file (relative to the package `root`). Script files are automatically included in the package zip when publishing, even if they don't match the `files` patterns.

After installation, scripts are automatically made executable (on Unix). Run them with `fglpkg run`:

```bash
# List all available commands from installed packages
$ fglpkg run --list
Available commands:
  COMMAND              PACKAGE              SOURCE     SCRIPT
  -------              -------              ------     ------
  db-migrate           dbtools              global     scripts/migrate.sh
  db-seed              dbtools              global     scripts/seed.py

# Run a command
$ fglpkg run db-migrate

# Pass arguments to the script (use -- to separate)
$ fglpkg run db-migrate -- --up --env production
```

### How It Works

- `fglpkg run` runs the **current project's own** `bin` first, then searches installed packages (the local and global stores) — so a project can run its own scripts, and a project bin takes precedence over an installed package of the same name (`run --list` marks the shadowed installed entry)
- If the same command name exists in multiple *installed* packages, an error is reported listing the conflicts
- On Unix, scripts are executed directly (relying on the shebang line, e.g., `#!/bin/bash`)
- On Windows, scripts are executed via `cmd.exe` or the appropriate interpreter based on file extension

### Writing Portable Scripts

For maximum compatibility, include a shebang line at the top of your scripts:

```bash
#!/usr/bin/env bash
set -euo pipefail
echo "Running migration..."
```

```python
#!/usr/bin/env python3
import sys
print("Seeding database...")
```

## Lifecycle Hooks

The optional `hooks` field declares steps to run on well-known events. The vocabulary is intentionally a closed set of declarative operations — arbitrary shell commands are not supported, since shell-based hooks are the dominant supply-chain attack vector in mainstream package managers.

```json
{
  "name": "poiapi",
  "version": "1.0.0",
  "hooks": {
    "postinstall": [
      { "op": "mkdir", "path": "var/cache" },
      { "op": "copy-files", "from": "templates/*.tpl", "to": "share/templates" }
    ],
    "prepublish": [
      { "op": "copy-files", "from": "vendor", "to": "dist/vendor" }
    ]
  }
}
```

### Events

Hooks run on the project (consumer) manifest, not on dependency manifests:

| Event          | When it fires                                            | Working directory |
|----------------|----------------------------------------------------------|-------------------|
| `preinstall`   | Before `fglpkg install` starts resolving packages        | project root      |
| `postinstall`  | After every dependency has been installed                | project root      |
| `prepublish`   | Before `fglpkg publish` builds the zip                   | project root      |
| `postpublish`  | After `fglpkg publish` finishes the registry update      | project root      |
| `preuninstall` | Before `fglpkg remove` deletes a package                 | project root      |

A failure in any operation aborts the surrounding command; later operations in the same hook are skipped.

### Operations

Two operations are supported in this release. More can be added without breaking the schema (`fetch-jar` and `compile-bdl` are planned for a later phase).

**`copy-files`** — copy a file, a directory tree, or every match of a glob.

```json
{ "op": "copy-files", "from": "templates/*.tpl", "to": "share/templates" }
```

- `from` is a relative path or a glob (`*`, `?`, `[…]`).
- `to` is a relative directory (created if missing) or a single-file destination.
- Absolute paths and `..` traversal are rejected at manifest load time.

**`mkdir`** — create a directory and its parents. No-op if the directory already exists; fails if the path exists as a file.

```json
{ "op": "mkdir", "path": "var/cache" }
```

### Migrating from `scripts`

The previous `scripts` field was defined but never executed. It has been removed. A manifest that still uses `scripts` fails to load with a hint pointing at `hooks` — convert each entry to one of the operations above.

## Package Documentation

Packages can include documentation files that consumers can browse after installation. Declare them using the `docs` field with glob patterns:

```json
{
  "name": "poiapi",
  "version": "1.0.0",
  "docs": ["README.md", "docs/**/*.md"]
}
```

Documentation is only included when the author explicitly declares the `docs` field — there are no default patterns. The glob patterns support `**` for matching any number of directory levels.

### Browsing Documentation

Use `fglpkg docs` to discover and read documentation for installed packages:

```bash
# List available documentation files
$ fglpkg docs poiapi
Documentation for poiapi@1.0.0:
  README.md
  docs/getting-started.md
  docs/api-reference.md

View a file: fglpkg docs poiapi <file>

# Display a specific file
$ fglpkg docs poiapi README.md

# You can also use just the filename (if unique)
$ fglpkg docs poiapi api-reference.md
```

**Web components.** A package installed as the `webcomponent` variant extracts into
`webcomponents/` and keeps no manifest of its own — several widgets would collide on one — so
there are no `docs` globs to consult and `fglpkg docs` reads the ownership record instead,
listing the documentation files the package actually installed.

Two consequences follow from how a web component is extracted:

- **Files at the zip root are not installed**, so documentation shipped as a top-level
  `README.md` or `LICENSE` is not reachable through `fglpkg docs`. Ship it under a
  subdirectory — `docs/`, or the component's own directory — to have it listed. A package whose
  documentation is all at the root reports that nothing was kept on disk, and says why.
- **The file list is a heuristic**, since nothing declares which files are documentation.
  Markup files (`.md`, `.rst`, `.adoc`) and conventional names (`README`, `LICENSE`,
  `CHANGELOG`, …) count anywhere. A plain `.txt` counts outside a component directory;
  inside one it needs a conventional name too, so a bundle's own resources and bundler output
  (`robots.txt`, `main.js.LICENSE.txt`) stay out of the listing.

### Docs Glob Patterns

The `docs` field supports standard glob syntax with `**` for recursive matching:

| Pattern | Matches |
|---|---|
| `README.md` | Only `README.md` in the package root |
| `*.md` | Any `.md` file in the package root |
| `docs/**/*.md` | Any `.md` file anywhere under `docs/` |
| `CHANGELOG.md` | Only `CHANGELOG.md` in the package root |

## Registry Authentication

### Logging In

`fglpkg login` (no arguments) opens a browser and completes an OAuth (authorization code + PKCE) login against the registry:

```bash
$ fglpkg login
Opening browser to complete login…
✓ Logged in to https://service.generointelligence.ai as jdeveloper
```

Credentials are stored in `~/.fglpkg/credentials.json` and refreshed automatically when they expire. For non-interactive machines, store a Personal Access Token instead:

```bash
fglpkg login --token <PAT>
```

Running `fglpkg login --token` switches the GI registry to PAT auth: it replaces any OAuth session from a previous browser login, so the token takes effect immediately (no `fglpkg logout` first). Logging in again with `fglpkg login` (no arguments) switches back to OAuth.

### Checking Your Identity

```bash
$ fglpkg whoami
Logged in to https://service.generointelligence.ai as jdeveloper
```

### Logging Out

```bash
fglpkg logout
```

### Using a Token in CI/CD

For non-interactive environments, provide a Personal Access Token via `FGLPKG_TOKEN` instead of running `fglpkg login`:

```bash
# macOS / Linux
export FGLPKG_TOKEN=<PAT>
fglpkg publish --ci        # --ci is non-interactive and prints a machine-readable status line
```

```cmd
REM Windows
SET FGLPKG_TOKEN=<PAT>
fglpkg publish --ci
```

`FGLPKG_TOKEN` overrides any stored credentials and authenticates every registry command. Installing **public** packages needs no token at all. (For a secondary Artifactory repo in CI, authenticate it with `fglpkg login --registry <name> --token <access-token>` — `FGLPKG_TOKEN` applies only to the GI registry. See [Secondary Repositories](#secondary-repositories-jfrog-artifactory).)

## Secondary Repositories (JFrog Artifactory)

By default fglpkg draws every BDL package from the Genero Intelligence (GI)
registry. If your team hosts **internal** packages in a **JFrog Artifactory**
instance, you can add it as a secondary repository: fglpkg will consume and
publish your internal packages there while still pulling public packages from GI.
This is entirely client-side — nothing changes on the GI side. (Java JARs are not
routed through Artifactory; they stay on Maven Central.)

> **In a hurry?** The [Artifactory quickstart](artifactory-quickstart.md) is the
> few-minute version of this section — declare → login → install → publish. The
> [full Artifactory guide](artifactory.md) is the complete reference (auth schemes,
> the collision guard, Maven routing, CI, and troubleshooting).

### 1. Declare the repository

Repositories are listed in a `registries` array. It contains **no secrets** —
credentials are stored separately by `fglpkg login`. Declare it in your project's
`fglpkg.json` (committed, so teammates get the URL on clone):

```json
{
  "name": "myapp",
  "version": "1.0.0",
  "dependencies": { "fgl": { "acme-utils": "^1.0.0" } },
  "registries": [
    {
      "name": "acme",
      "type": "artifactory",
      "url": "https://artifactory.acme.example/artifactory",
      "repoKey": "fgl-internal-generic",
      "priority": 2,
      "auth": "bearer",
      "packages": ["acme-*"]
    }
  ]
}
```

Or provision it once for every project on the machine in `~/.fglpkg/config.json`
(same shape) — useful for an ops team:

```json
{ "registries": [ { "name": "acme", "type": "artifactory", "url": "…", "repoKey": "…", "priority": 2, "auth": "bearer" } ] }
```

There are three layers, mirroring how npm (`.npmrc`) and NuGet (`NuGet.config`)
separate *what to fetch* from *how to authenticate*:

| Layer | File | Scope | Committed? |
|---|---|---|---|
| Project | `fglpkg.json` `registries` | This repo — team-shared | **Yes**, checked in |
| Machine | `~/.fglpkg/config.json` | Per-user default for every project | No (per developer) |
| Secrets | `~/.fglpkg/credentials.json` | Per-user tokens, keyed by URL | **Never** |

Because the registry declarations live in the committed `fglpkg.json`, a clean
clone needs no registry setup: **clone → `fglpkg login --registry <name>` →
`fglpkg install`** just works. Each developer supplies only their own credentials;
nobody re-declares the registries, and no secret is ever committed.

#### Precedence and merge across all config

The three layers apply to **every** config key in one predictable order — highest
precedence first:

```
environment  >  project fglpkg.json  >  ~/.fglpkg/config.json  >  built-in default
```

- **Collections merge.** `registries` combine across layers by `name`: a higher
  layer **replaces a same-named entry wholesale** (repeat its `url`/`auth`/`repoKey`
  when you override one) and contributes any new names. The effective set is
  priority-sorted.
- **Scalars replace.** `defaultRegistry`, `defaultConsumeRegistry`, and
  `mavenMirror` take the first value set in precedence order; a blank value is
  "unset" and never shadows a lower layer.

**Routing is repo-settable; policy is not.** A checked-in `fglpkg.json` may set
*where* dependencies come from (`registries`, `defaultRegistry`,
`defaultConsumeRegistry`, `mavenMirror`). It may **not** set security or UX policy:
`signing.enforce`, the update-check preferences, and credentials are user/global
only (environment or `~/.fglpkg/`). This is deliberate — cloning a repo can point
you at its registries, but it can never weaken *your* signature enforcement or read
your tokens. Naming one of those keys in `fglpkg.json` is rejected with a hint
pointing at where it belongs.

Manage the checked-in project layer from the CLI with `fglpkg registry add <name>
<url> --local` (and `--local` on `registry remove`). Without a scope flag,
`registry add` writes the per-user `~/.fglpkg/config.json`; `--global`/`-g` selects
that explicitly.

Descriptor fields:

| Field | Required | Meaning |
|---|---|---|
| `name` | Yes | Logical id used in `--registry`, credentials, and dependency pins |
| `type` | Yes | `"genero"` or `"artifactory"` |
| `url` | Yes | Base URL, including any context path (e.g. `…/artifactory`) |
| `repoKey` | For `artifactory` | The Artifactory **generic** repository key |
| `priority` | Yes | Lower is tried first; must be unique. Ordering only — not a precedence tiebreak |
| `auth` | No | `bearer` (default) \| `basic` \| `apikey` \| `anonymous` |
| `packages` | No | Glob allow-list (e.g. `["acme-*"]`); names outside it are never queried against this repo |

Instead of hand-editing JSON, let `fglpkg` manage these entries — it validates
the result before writing and auto-assigns the priority after `gi` when you omit
`--priority`:

```bash
# Paste the repository URL as Artifactory shows it — the repo key is split off
# the end and recorded as "repoKey", so --repo-key is optional:
fglpkg registry add acme https://artifactory.acme.example/artifactory/fgl-internal-generic \
    --packages "acme-*"                                   # writes ~/.fglpkg/config.json

# Equivalent, spelling the key out explicitly:
fglpkg registry add acme https://artifactory.acme.example/artifactory \
    --repo-key fgl-internal-generic --packages "acme-*"
fglpkg registry add acme https://… --repo-key K --local # writes the project fglpkg.json
fglpkg registry remove acme
```

The key is only inferred from the single path segment following `/artifactory` —
a deeper path (`/artifactory/api/storage/…`) or a URL with no `/artifactory`
segment is treated as a plain base URL, so `--repo-key` is still required there.
A `--repo-key` that disagrees with the key in the URL is rejected rather than
guessed at.

`add` defaults `--type` to `artifactory`; pass `--type genero`, `--auth`, or
`--priority` as needed. It refuses to redefine the built-in `gi` or collide on
name or priority.

Check the effective configuration and login status any time:

```bash
fglpkg registry list
# NAME   TYPE         PRIO  AUTH    LOGIN  SOURCE   DEFAULT  URL
# gi     genero       1     bearer  env    builtin  publish* https://service.generointelligence.ai
# acme   artifactory  2     bearer  no     project  consume  https://artifactory.acme.example/artifactory
```

The `LOGIN` column shows `yes` (stored credentials), `env` (GI authenticated by
`FGLPKG_TOKEN`), `no` (none), or `anon` (no auth needed). The `SOURCE` column
shows where each entry came from — `builtin` (the always-present GI entry),
`global` (`~/.fglpkg/config.json`), or `project` (the committed `fglpkg.json`) —
so you can confirm which registries a clone inherited from the repo. The `DEFAULT`
column shows a registry's default role: `consume` (the sole source consulted for
`install`/`update`/`search`/`info`/`outdated`), `publish` (the default publish
target), `both`, or `-` — see [Consume from one repository only](#5-consume-from-one-repository-only).

### 2. Log in

Credentials are per-repository, so you stay logged into GI and every secondary
repo simultaneously. Use the flag matching the repo's `auth` scheme:

```bash
fglpkg login --registry acme --token <access-token>           # bearer (recommended)
fglpkg login --registry acme --user <u> --password <p|token>  # basic
fglpkg login --registry acme --api-key <key>                  # apikey
fglpkg logout --registry acme
```

A JFrog access token can be used as the `bearer` token or as the `basic`
password. `FGLPKG_TOKEN` authenticates GI only — it has no effect on secondary
repos.

### 3. Consume packages

`fglpkg install` resolves each dependency to the repository that owns its name and
records the source in `fglpkg-lock.json` (`"registry": "acme"`), so installs are
reproducible. If a name exists in **more than one** repository, fglpkg stops with
a collision error rather than guessing — this is the dependency-confusion
safeguard. Resolve it by pinning the source:

```json
"dependencies": { "fgl": { "utils": { "version": "^1.0.0", "registry": "acme" } } }
```

or add + pin in one step:

```bash
fglpkg install utils --registry acme     # resolves from acme and writes the pin
```

A `packages` allow-list (e.g. `"packages": ["acme-*"]`) makes the split
structural, so those names are only ever looked for in your Artifactory and never
collide with GI.

**Transitive dependencies** of an Artifactory package carry the pins their author
declared, so they resolve from the intended repository automatically. A pin in
your own `fglpkg.json` always overrides a package's declared pin.

`fglpkg search <term>` fans out to every configured repository and tags each
result with its source repo; add `--registry <name>` to scope the search to one.

### 4. Publish packages

```bash
fglpkg publish --registry acme            # deploy the built zip + sidecar manifest
fglpkg publish --registry acme --dry-run  # preview the PUT URLs, no network
fglpkg publish --registry acme --force    # overwrite an existing variant (refused by default)
```

To stop typing `--registry`, set a default publish target — resolved as
`FGLPKG_PUBLISH_REGISTRY` → project `defaultRegistry` → global `defaultRegistry` →
GI:

```json
{ "defaultRegistry": "acme", "registries": [ … ] }
```

A bare `fglpkg publish` then deploys to `acme`; `fglpkg publish --registry gi`
still targets GI when you need it.

### 5. Consume from one repository only

By default the consuming commands consult every configured repository, and a name
found in more than one is a hard error rather than a guess. If your Artifactory
proxies **everything** — public packages included — that guard fires on every
public name, because each one exists in both GI and your mirror. Declare a
**default consume registry** to make your repository the single source:

```json
{
  "registries": [ { "name": "acme", "type": "artifactory", "url": "…", "repoKey": "…" } ],
  "defaultConsumeRegistry": "acme"
}
```

```bash
# writes the descriptor and the default together
fglpkg registry add acme https://acme.jfrog.io/artifactory/GeneroBDL --local --consume-default
fglpkg registry list     # the DEFAULT column shows acme = consume
```

Resolved as `FGLPKG_CONSUME_REGISTRY` → project `defaultConsumeRegistry` → global
`defaultConsumeRegistry` → unset (consult everything). It covers `install`,
`update`, `search`, `info`, and `outdated`. Declared in the committed
`fglpkg.json`, a clean clone resolves from the right repository immediately — only
`fglpkg login` stays per-developer.

This is **exclusion, not precedence**: only that repository is consulted, so two
repositories are never silently tie-broken. There is deliberately no
"higher-priority repository wins" mode — it would reopen the hole the collision
guard closes. `priority` continues to control only query order and `search`
de-duplication.

Overrides, strongest first: `--registry <name>` for one command, a per-dependency
`registry` pin for one dependency, and a lockfile-recorded source for one locked
package. A package missing from the default repository is a clear not-found naming
it, never a silent fallback:

```json
{ "dependencies": { "fgl": { "logft": { "version": "^2.0.0", "registry": "gi" } } } }
```

For the complete design, see
[specs/artifactory-secondary-repository.md](../specs/artifactory-secondary-repository.md).

## Workspaces (Monorepos)

Workspaces let you develop multiple related packages in a single repository. Local packages are automatically linked via `FGLLDPATH` without needing to publish and install them.

### Setting Up a Workspace

```bash
# In your monorepo root
fglpkg workspace init packages/myutils packages/dbtools
```

This creates a `fglpkg.workspace.json` file. Each listed path should contain its own `fglpkg.json`.

### Adding Members

```bash
fglpkg workspace add packages/newlib
```

### Listing Members

```bash
$ fglpkg workspace list
Workspace: /path/to/monorepo
  myutils                        v1.0.0
  dbtools                        v2.1.0
  newlib                         v0.1.0
```

### Workspace Info

```bash
fglpkg workspace info
```

### How It Works

When `fglpkg env` detects that you are inside a workspace, it adds each member's source directory to `FGLLDPATH` with higher priority than installed packages. This means you can edit a local package and immediately use it in another member without re-publishing.

## Lock Files

When you run `fglpkg install`, a `fglpkg-lock.json` file is created alongside your `fglpkg.json`. The lock file pins:

- Exact resolved versions of every BDL package
- Download URLs and SHA256 checksums
- The Genero version used at resolution time
- Under `root.declared`, the dependency constraints it was resolved *from* — this is what lets `install` tell that `fglpkg.json` has been edited (see [Editing fglpkg.json by Hand](#editing-fglpkgjson-by-hand))

This ensures reproducible installs across machines and CI environments. Commit `fglpkg-lock.json` to version control.

**Keep formatters off it.** `fglpkg-lock.json` is machine-generated and written for byte-stable, minimal diffs. Because it now ends in `.json`, generic JSON tooling — editor "format on save", Prettier, pre-commit JSON hooks — may reformat it and produce noisy, spurious diffs. Add it to your formatter's ignore list (e.g. a `.prettierignore` entry `fglpkg-lock.json`), the same way `package-lock.json` is universally ignore-listed.

**Migrating from the old name.** Earlier fglpkg versions named this file `fglpkg.lock`. The first `fglpkg install` or `fglpkg update` you run in a project that still has a `fglpkg.lock` renames it to `fglpkg-lock.json` and prints a one-line notice; commit the rename. (An older lock — one written before dependency-set tracking — also re-resolves once on that first install, which can move versions within your constraints, so review the resulting diff.) Once `fglpkg-lock.json` exists it is authoritative, and any leftover `fglpkg.lock` beside it is ignored.

To bypass the lock and re-resolve everything:

```bash
fglpkg update
```

To assert the lock is already correct and fail rather than re-resolve (CI):

```bash
fglpkg install --frozen
```

## Package Signature Verification

Every artifact the GI registry serves is signed with **Ed25519** over a canonical (RFC 8785 / JCS) payload of the package's identity and `sha256`. On install, `fglpkg` reconstructs that payload and verifies the signature — proving the bytes you received are exactly what the registry stored. This sits a layer above the plain SHA-256 integrity check, defending against transport, mirror, and cache tampering.

Trust is anchored in a **root public key pinned inside the fglpkg binary**: the registry's working keys are published in a signed manifest (`GET /registry/.well-known/keys.json`), itself signed by that pinned root — so a rogue registry can't substitute its own keys. The verified manifest is cached at `~/.fglpkg/keys.json`, so reinstalls and `--production` deploys work offline.

This gives integrity **and** authenticity for the registry artifact. It does *not* prove *who built* the package (that is a separate, opt-in provenance layer, not in this release), and Java JARs pulled from Maven Central keep their existing checksum-only trust.

### Enforcement modes

Set `signing.enforce` in `~/.fglpkg/config.json` (or the `FGLPKG_SIGNING` environment variable, which wins):

```json
{ "signing": { "enforce": "warn" } }
```

| Mode | Behaviour |
|---|---|
| `warn` *(default)* | A bad or missing signature warns but the install continues. |
| `require` | A bad or missing signature aborts the install before anything is fetched. |
| `off` | Signature verification is skipped entirely. |

Under `require`, verification runs **before** the artifact is downloaded — the signature covers the `sha256`, so it can be checked from the registry metadata, and the usual checksum check then binds the downloaded bytes to the signature you already verified. A refused package therefore leaves nothing behind: no files under `.fglpkg/`, and no entry in `fglpkg-lock.json`. When you named the package on the command line, `fglpkg.json` keeps the dependency you asked for; `fglpkg remove <pkg>` drops it.

This matters for pipelines that retry. Under `require`, the **lock record** of an already-installed package is re-verified on every run, so a second attempt cannot accept what the first one refused. Note what that does and does not establish: the record is re-checked, but installed files are matched to it by package name, so it is not a proof that the files on disk are the version the lock names. (Under `warn` an already-installed package is not re-checked, since the warning was issued when it was installed; use `fglpkg audit signatures` to audit the store on demand.)

`fglpkg install --no-verify-signature` skips verification for a single run (discouraged; for emergencies).

## Character Encoding Compatibility

`fglcomp` and `fglform` write string literals into `.42m`, `.42f` and `.42s` in the encoding of the **build locale**. A package compiled under UTF-8 and consumed under ISO-8859-15 therefore displays mojibake — and, less visibly but more dangerously, reports wrong string lengths. Nothing in the artifacts stops you installing such a package; it simply misbehaves at runtime.

fglpkg records what a package was built with, and refuses a verified mismatch.

### What `pack` records

`fglpkg pack` records only what the staged artifacts **prove**, and leaves the field absent otherwise. Absent means `install` performs no check, which is what every package published before this feature already does.

What each artifact can prove differs sharply, measured against Genero 6.00.01:

| Artifact | What its bytes prove |
|---|---|
| `.42s` (string resource) | **Reliable.** An ASCII resource has no byte ≥ `0x80`, a UTF-8 one decodes as UTF-8, an 8-bit one does not. Identical whatever locale `fglmkstr` ran under. |
| `.42m` (p-code) | **No high byte proves ASCII; a high byte proves nothing.** A `.42m`'s own structure contains bytes ≥ `0x80` — opcode operands, the embedded source-path length. Of 99 real modules compiled from pure-ASCII sources, only 21 had none. The file is byte-identical across build locales, so it records no charset of its own. |
| `.42f` (compiled form) | **Reliable, like a `.42s`.** The form's content is its source's bytes copied through, so a byte scan classifies it. The XML prolog is not read at all: it names the **build locale** and never the content — the same UTF-8 `.per` compiled under `en_US.UTF-8`, `LANG=C` and `en_US.ISO8859-15` gives identical *text* bytes and prologs of `UTF-8`, `ASCII` and `ISO-8859-15` — and `fglrun` uses the form's bytes as stored whatever the prolog says. (The rest of the form is not identical: the build locale counts a label in characters or in bytes, so a `Café:` label gives form width 18 under UTF-8 and 19 under `C`. Only the text bytes are classified.) |

From that, `characterEncoding` describes the package's **code** (`.42m` / `.42f`):

| Evidence | Recorded |
|---|---|
| Every code artifact has no byte ≥ `0x80` | `US-ASCII` |
| A form's high bytes decode as UTF-8 | `UTF-8` |
| A pure-ASCII `.4gl` sits beside each `.42m` | `US-ASCII` — see below for what "pure-ASCII" has to mean |
| Anything else | **nothing**, with a note naming the file and why |

A `.42m` is the one artifact a byte scan cannot classify, so it is the one that needs its source. That source is what makes the ASCII practice provable, and `pack` checks it properly:

- **`&include` files are followed**, recursively, because they put their text in the module too. A pure-ASCII `Hi.4gl` that does `&include "greet.inc"` on a UTF-8 `greet.inc` compiles to a `.42m` carrying that text. Every separator `fglcomp` accepts is recognized: a sweep of every ASCII byte through the three separator positions found exactly four — space, tab, form feed and carriage return — so an unusual spelling cannot slip an include past the scan. An include `pack` cannot find — `fglcomp` also searches its `-I` paths, which `pack` cannot know — proves nothing, so the value is left absent.
- **A source much newer than its module proves nothing**, because it may not be the source the module was built from. Edit a `.4gl` to remove a literal and forget to recompile, and the old rule read the new source as proof about the old p-code. A source newer by a copy's margin is still believed: a checkout or a `cp -r` writes a tree in arbitrary order within one moment, while a forgotten rebuild is minutes or hours apart.

When you pack from a build tree the sources are there; when you pack a dist directory they are not, and an all-ASCII package then simply records nothing rather than being guessed at.

`pack` never consults your shell. An earlier version fell back to `fglrun -i` when the bytes were undecidable — which, given the measurements above, was most packages. Byte-identical artifacts then installed everywhere when packed under `LANG=C` and were refused by ISO-8859-15 consumers when packed under `en_US.UTF-8`. Recording nothing is the honest answer.

String resources are recorded **per file**, because a package may ship one `.42s` per language and charset:

```jsonc
{
  "characterEncoding": "US-ASCII",
  "stringResourceEncodings": {
    "res/Messages.utf8.42s": "UTF-8",
    "res/Messages.latin9.42s": "ISO-8859-15"
  }
}
```

An ASCII resource constrains nothing and is omitted. Only a declaration can tell `ISO-8859-1` from `ISO-8859-15`, so declare an entry for a resource whose 8-bit charset the bytes cannot name.

If you declare `characterEncoding`, `pack` cross-checks it — but only against a contradiction it can actually **prove**, which is a form whose own bytes decode as UTF-8 under a declaration that is not UTF-8:

```console
$ fglpkg pack
error: declared characterEncoding "ISO-8859-15" contradicts the package's artifacts:
  the text in forms/Login.42f decodes as UTF-8
```

A prolog that contradicts the form's content is neither acted on nor reported. `fglrun` reads a form's bytes as stored — measured with a form holding `Café crème`, built under three locales and run under two — and the front ends never see the file at all, since `fglrun` parses it and sends them an AUI tree. (A *generic* XML parser is a different matter: `encoding='ASCII'` over UTF-8 bytes is not well-formed XML. No Genero tool reads a `.42f` that way.)

Declaring `US-ASCII` for a package whose p-code happens to contain a structure high byte is **correct and accepted**; so is declaring it beside a UTF-8 `.42s`, because that field describes the code.

### What `install` enforces

```console
$ fglpkg install acme-widget
error: acme-widget is not compatible with this Genero environment:
  - built with character encoding ISO-8859-15, but this environment uses UTF-8
  Install it under a matching environment, or run 'fglpkg install --force-character-encoding' to install anyway (at your own risk).
```

Deliberately quiet, or advisory:

- **`US-ASCII` is never checked.** ASCII-7 is a subset of every charset Genero supports, so such a package is portable by construction.
- **A package that declares nothing installs without comment.**
- **A string resource mismatch warns; it never refuses.** A `.42s` is used as its bytes stand, with no transcoding, so a mismatch is real — a UTF-8 resource under an ISO-8859-15 runtime shows raw bytes and reports length 12 for a 10-character string. But a package may ship a resource per charset for you to select at runtime, so refusing the whole package would block a consumer who was going to use a different one:

```console
$ fglpkg install acme-widget
warning: acme-widget ships string resources this environment (UTF-8) cannot read correctly:
  - res/Messages.latin9.42s is ISO-8859-15
  Text from those files will display incorrectly and report the wrong length. Select a resource file matching your charmap, or rebuild the .str under it.
```

- **An environment `fglpkg` cannot read warns rather than refusing.** Where `fglrun` is absent — a build container that only vendors packages — the declaration is advisory until a program actually runs.

### Best practice for a published package

**Keep your `.4gl` and `.per` sources pure ASCII-7 — including anything they `&include`** — and put translatable text in `.str` / `.42s` string resources, in whichever languages and encodings you need, letting the consumer select them at runtime.

Following that is what `pack` can prove: with the sources staged beside the artifacts it records `characterEncoding: "US-ASCII"`, which `install` never checks, and names each localized resource separately so a consumer is warned about the one file that does not match instead of being refused the package.

Two things will cost you the proof, and `pack` says which on stderr: a non-ASCII `&include` that the source pulls in, and a source left newer than the module it was supposed to produce. Recompile, or declare `characterEncoding` yourself.

You declare these fields in your own `fglpkg.json`, and `pack` ships them in a file of their own inside the archive, `fglpkg-encoding.json`, next to the shipped manifest. That is so an older fglpkg can still read your package: fglpkg 4.2.9 and earlier refuse a manifest field they do not know, and refusing it would cost them `docs`, `run`, the version in `list` and the merged `FGLLDPATH` root. A package that proves nothing ships no such file. One thing to know if you declare any of the three: your own project then needs fglpkg 4.2.10 or later to work on, because a project's own manifest is always read strictly. People who install your package are not affected.

### Length semantics

`lengthSemantics` (`"char"` or `"byte"`) declares the `FGL_LENGTH_SEMANTICS` a consumer must use. Unlike the encoding it cannot be derived — it is a property of your code's behaviour, not its bytes. A loop over `getCharAt`, or a sorting routine, can produce nonsense under the wrong setting while the bytes look identical.

Declare it only when your code genuinely depends on it. It restricts who can use the package: an application on Informix uses BYTE semantics even under UTF-8, so a package pinned to `"char"` cannot be used there. Omitting it means "no constraint", which is the right answer for most packages.

Note that `"char"` cannot be combined with a single-byte `characterEncoding` such as `ISO-8859-15` — the runtime reports `CHAR` as `BYTE` under a single-byte charmap, so the combination could never be satisfied, and `pack` rejects it.

`US-ASCII` is the exception, and it is the common case: that field describes your **code**, and ASCII-7 code is a subset of every charset including the multibyte ones, so it constrains no consumer charmap — which is why `install` skips it. ASCII code that walks a UTF-8 `.42s` string with `getCharAt` genuinely needs `"char"`, and a UTF-8 consumer satisfies both.

### Testing and CI

`FGLPKG_CHARMAP` and `FGLPKG_LENGTH_SEMANTICS` override detection, mirroring `FGLPKG_GENERO_VERSION`. With both set, `fglrun` is never run, so a build container with no Genero toolchain can still pack and install.

## Auditing dependencies for vulnerabilities

`fglpkg audit` cross-checks the Java JARs recorded in `fglpkg-lock.json` against the public [OSV.dev](https://osv.dev) advisory database and reports any known vulnerabilities. It needs a `fglpkg-lock.json`, so run `fglpkg install` first.

```bash
fglpkg audit
fglpkg audit --json
fglpkg audit --severity high
fglpkg audit --production
```

Flags:

| Flag | Effect |
|---|---|
| `--json` | Emit a schema-versioned JSON report on stdout (each finding carries a `cvssScore` where one could be computed) instead of the human-readable table |
| `--severity <low\|medium\|high\|critical>` | Severity floor that fails the build. Default `medium`. Accepts either form — `--severity high` and `--severity=high` both work |
| `--production` (alias `--prod`) | Skip JARs recorded under the `dev` scope; optional-scoped JARs are still audited |
| `--offline` | Reserved for a future cached-advisory mode; it currently errors |

**Exit codes** make `audit` a CI gate:

| Code | Meaning |
|---|---|
| `0` | Clean — no findings at or above the severity floor |
| `1` | At least one finding at or above the floor |
| `2` | The command itself failed (missing lockfile, network error, `--offline`, an unknown flag) |

**How severity is decided.** A finding's severity comes from the advisory's GHSA label when present. When that label is absent it is derived from the advisory's CVSS v3 vector (and the computed base score is reported as `cvssScore` in `--json`). Only when neither a GHSA label nor a scorable CVSS v3 vector is available does a finding default to `medium` — erring conservative so an unclassified CVE still surfaces at the default floor rather than slipping below it.

**Transient failures are retried.** OSV.dev is queried once per JAR coordinate. A transient failure (HTTP 429, 5xx, or a transport error) is retried with exponential backoff, honoring a server-supplied `Retry-After`, before the audit gives up. A persistent failure fails closed and reports an error (exit 2) — a partially-checked tree is never reported as clean.

**Coverage caveats.** Two notes are printed with every report:

- **BDL packages are not scanned** — no public advisory feed indexes them yet.
- **Web-component front-end (JavaScript) dependencies are not scanned** — this note is added when the project installs any webcomponent package.

### The `audit signatures` subcommand

`fglpkg audit signatures` is a distinct subcommand: rather than scanning Java JARs for CVEs, it re-verifies the Layer 1 registry signatures (see [Package Signature Verification](#package-signature-verification)).

```bash
fglpkg audit signatures
```

Re-verifies every package in `fglpkg-lock.json` against the current keys manifest, printing one line per package and exiting non-zero if any package is unsigned or fails to verify — suitable as a CI gate.

Results are reported by kind, because they call for different responses:

| Marker | Meaning | What to do |
|---|---|---|
| `✓` | the signature verifies | nothing |
| `!` **key not yet valid** | the signature verifies, but the artifact was uploaded *before* the signing key's `validFrom` | a registry key-rollout matter, not a sign the artifact was altered — the registry operator re-issues the keys manifest |
| `✗` **retired key** | the signature verifies, but the artifact was uploaded *after* the key's `validTo` | the condition `validTo` exists to catch; establish why a retired key was still signing before trusting the artifact |
| `✗` **error** | the signature does not verify, its key is unknown, or the upload time is unreadable | treat as a tampering question |
| `✗` **signature missing** | no signature recorded at all | the artifact predates signing, or was published by a registry that does not sign |

Every one of these fails the audit and exits 1 — `fglpkg install` under `FGLPKG_SIGNING=require` refuses them all, and an audit that passed what `install` refuses would be worse than one that did not tell them apart. The summary line names the counts per kind.

## Software Bill of Materials (SBOM)

`fglpkg sbom` emits a Software Bill of Materials for the current project, generated entirely from `fglpkg-lock.json` — it makes **no network calls**, so it works offline and in a sealed CI build. It needs a `fglpkg-lock.json`, so run `fglpkg install` first.

```bash
fglpkg sbom                       # CycloneDX JSON to stdout
fglpkg sbom -o sbom.json          # write to a file
fglpkg sbom --pretty              # indented JSON (default is compact)
fglpkg sbom --production          # skip dev-scoped JARs
```

Flags:

| Flag | Effect |
|---|---|
| `-o`, `--output <path>` | Write the document to a file instead of stdout |
| `--pretty` | Indent the JSON (the default is compact) |
| `--production` (alias `--prod`) | Skip JARs recorded under the `dev` scope |
| `--format <cyclonedx\|spdx>` | Output format. Default (and only supported) `cyclonedx`; `spdx` is reserved for a future release and errors today. Accepts either form — `--format cyclonedx` and `--format=cyclonedx` both work |

The v1 output is CycloneDX 1.5 JSON. The document's serial number is derived from its content, so it is stable across runs for the same lockfile. Set `SOURCE_DATE_EPOCH` (the reproducible-builds convention) to a Unix timestamp to pin the document's timestamp for a byte-reproducible SBOM; otherwise the timestamp reflects the current time.

## Package Ownership

Each package is owned by the partner (tenant) that first published it, and ownership governs who may publish new versions and who can see private or pending versions. Ownership and collaborator management are handled by registry administrators through the Genero Intelligence portal — there is no `fglpkg` CLI command for it.

## Troubleshooting

### "not logged in" when publishing

Make sure you have authenticated:

```bash
fglpkg login
```

Or set the `FGLPKG_TOKEN` environment variable.

### Packages not found by Genero after install

Make sure your environment is set up:

**macOS / Linux** — your shell profile should include:

```bash
eval "$(fglpkg env --global)"
```

Restart your shell or run `source ~/.bashrc` after adding it.

**Windows (PowerShell)** — run before building, or add to `$PROFILE`:

```powershell
fglpkg env --global --shell powershell | Invoke-Expression
```

**Windows (cmd.exe)** — run before building:

```cmd
fglpkg env --global --shell cmd > setup-env.bat
call setup-env.bat
```

**Windows (Git Bash / WSL)** — `--shell sh` is required, since the Windows default
is Command Prompt syntax:

```bash
eval "$(fglpkg env --global --shell sh)"
```

**Genero Studio** — paste the output of `fglpkg env --gst` into your project's environment settings.

If `fglpkg env` printed the variables but Genero still cannot find the files,
check that they actually reached your environment — a PowerShell session fed
Command Prompt syntax reports `'%FGLLDPATH%' is not recognized` and sets nothing.
Use `--shell powershell` there.

### Stale lock file

If dependencies in `fglpkg.json` have changed and `fglpkg install` says the lock file is stale, it will automatically re-resolve. You can also force it:

```bash
fglpkg update
```

### A locked dependency can no longer be downloaded

When `fglpkg install` restores a pinned dependency from `fglpkg-lock.json` and the download fails, the message depends on what the server said. This applies to both BDL and webcomponent packages.

- **HTTP 404 / 410 — no longer available.** The registry no longer serves the pinned `name@version`: it was deleted or withdrawn, or you do not have access to it. (A private registry commonly answers 404 rather than 403 for a package you cannot see, so this can simply mean you need to log in.) fglpkg names the package and offers three ways out:

  ```bash
  fglpkg login             # authenticate, if the package is private
  fglpkg update            # re-resolve to a still-available version
  fglpkg remove <name>     # drop this dependency from the project
  ```

- **Transport error / HTTP 408 / 429 / 5xx — transient.** A connection failure, timeout, rate limit, or server-side error. It is usually temporary — wait a moment and retry (check your connection if it persists).

- **HTTP 403 — authentication failure.** A bad or missing credential for the repository (JFrog Artifactory returns 403, not 401, for this). Run `fglpkg login` (or `fglpkg login --registry <name>` for a secondary repo).

### `fglpkg list` shows a package I removed

`list` reports what `fglpkg-lock.json` records as installed (and, under `--flat`, what is actually on disk under `.fglpkg/packages/`), so a package that is gone from `fglpkg.json` but still listed means the store hasn't been reconciled yet. Run `fglpkg install` — it re-resolves and prunes the orphan (see [Pruning](#pruning-converging-on-the-manifest)). If it persists, you are most likely on a **global** install (`~/.fglpkg/`), which is shared across projects and deliberately never pruned; check with `fglpkg list --local` vs `fglpkg list --global`.

### Wrong Genero version detected

Override the detected version:

```bash
# macOS / Linux
export FGLPKG_GENERO_VERSION=4.1.0
fglpkg install
```

```cmd
REM Windows
SET FGLPKG_GENERO_VERSION=4.1.0
fglpkg install
```

### Using a private registry

Point fglpkg at your registry:

```bash
# macOS / Linux
export FGLPKG_REGISTRY=https://registry.example.com
```

```cmd
REM Windows
SET FGLPKG_REGISTRY=https://registry.example.com
```

Add this to your shell profile or batch script for persistence.

### Checking the installed version

```bash
fglpkg version
```

This shows the version and build number embedded at compile time.
