# The `fglpkg.json` Manifest — Reference

`fglpkg.json` is the **package manifest** for the fglpkg toolchain. It is the
single source of truth that describes a Genero BDL package (or a project that
consumes packages): its identity, its dependencies, what gets published, and
what runs at install/publish time.

This document explains what the file is *for*, how it is *structured* and
*parsed*, and gives a *detailed description of every key*. It is a companion to
the machine-readable [JSON Schema](../schema/fglpkg.schema.json) and the
task-oriented [user guide](user-guide.md). Where the two ever disagree with the
CLI's own strict parser, the parser wins — see [Parsing & validation
rules](#parsing--validation-rules).

---

## Table of contents

- [1. Purpose & function](#1-purpose--function)
- [2. Where the file lives & how it is found](#2-where-the-file-lives--how-it-is-found)
- [3. Project vs. package: two roles, one file](#3-project-vs-package-two-roles-one-file)
- [4. How fglpkg decides what kind of package this is](#4-how-fglpkg-decides-what-kind-of-package-this-is)
- [5. Parsing & validation rules](#5-parsing--validation-rules)
- [6. Property reference](#6-property-reference)
  - [6.1 Identity & registry metadata](#61-identity--registry-metadata)
  - [6.2 Runtime compatibility](#62-runtime-compatibility)
  - [6.3 Entry points & runnable content](#63-entry-points--runnable-content)
  - [6.4 Packaging layout](#64-packaging-layout)
  - [6.5 Dependencies](#65-dependencies)
  - [6.6 Java dependency object](#66-java-dependency-object)
  - [6.7 Lifecycle hooks](#67-lifecycle-hooks)
  - [6.8 Tooling & legacy keys](#68-tooling--legacy-keys)
  - [6.9 Maven mirror for JAR downloads](#69-maven-mirror-for-jar-downloads)
  - [6.10 Registries & default registry](#610-registries--default-registry)
- [7. Worked examples](#7-worked-examples)
- [8. Editor integration](#8-editor-integration)
- [9. Field summary table](#9-field-summary-table)

---

## 1. Purpose & function

`fglpkg.json` plays the same role for Genero BDL that `package.json` plays for
Node.js or `Cargo.toml` plays for Rust. A single JSON file, checked into the
project root, drives every fglpkg operation:

| Operation | What the manifest supplies |
|---|---|
| `fglpkg install` | The dependency graph (`dependencies`, `devDependencies`, `optionalDependencies`) to resolve, lock, and download. |
| `fglpkg install <pkg>` / `fglpkg remove` | The manifest is rewritten in place to record the change. |
| `fglpkg pack` / `fglpkg publish` | Identity (`name`, `version`), the file-selection rules (`root`, `importRoot`, `files`, `include`, `docs`, `bin`, `profile`), and registry metadata (`description`, `license`, `repository`, `author`, `visibility`, `keywords`). |
| `fglpkg env` | Combined with the lock file to build `FGLLDPATH` / `CLASSPATH` and the resource paths (`FGLRESOURCEPATH`, `FGLDBPATH`, `FGLIMAGEPATH`, `FGLPROFILE`). |
| `fglpkg bdl` | The list of runnable `programs`. |
| Install/publish lifecycle | The declarative `hooks` to run around each event. |
| Registry search & `fglpkg info` | `description`, `author`, `license`, `repository`. (`keywords` is advisory only — not currently matched by `fglpkg search`.) |

Because the manifest is consumed by both the local CLI **and** the registry, it
must stay accurate: fields such as `dependencies` and `genero` propagate to
everyone who later installs the package.

The canonical definition of the file's shape lives in Go, in
[internal/manifest/manifest.go](../internal/manifest/manifest.go) — the
`Manifest` struct and its `Load`, `Validate`, and `ValidateForPublish`
functions. The constant filename is `fglpkg.json` (never configurable).

---

## 2. Where the file lives & how it is found

- The manifest is always named **`fglpkg.json`** and lives in the **root of the
  project or package** (the directory you run `fglpkg` from).
- Its presence is one of the two signals (`fglpkg.json` **or** a `.fglpkg/`
  directory) that fglpkg uses to decide it is operating *inside a project*, and
  therefore that dependencies should install **locally** to `.fglpkg/` rather
  than globally. See "Local vs Global" in the [user guide](user-guide.md).
- `fglpkg init` scaffolds one interactively; `fglpkg init --template
  library|app|webcomponent` pre-fills it for a common project kind (see
  [internal/cli/templates.go](../internal/cli/templates.go)).
- The file is loaded with `manifest.Load(dir)`. When absent, some commands fall
  back to a blank in-memory manifest (`name` = the directory basename,
  `version` = `0.1.0`) via `LoadOrNew`, but publishing always requires a real
  file on disk.

---

## 3. Project vs. package: two roles, one file

The same schema serves two audiences. Nothing in the file *type-tags* which one
you are — the fields you populate imply it.

**A consuming project** typically only needs identity plus its dependency list:

```json
{
  "name": "myproject",
  "version": "1.0.0",
  "description": "My Genero BDL project",
  "author": "Jane Developer",
  "license": "MIT",
  "dependencies": {
    "fgl": {
      "myutils": "^1.0.0",
      "dbtools": "2.1.0"
    },
    "java": [
      { "groupId": "com.google.code.gson", "artifactId": "gson", "version": "2.10.1" }
    ]
  }
}
```

**A publishable package** adds the fields that describe *what to ship* and the
registry metadata that publishing requires:

```json
{
  "name": "poiapi",
  "version": "1.0.0",
  "description": "POI API for Genero BDL",
  "author": "Jane Developer",
  "license": "MIT",
  "repository": "https://github.com/org/poiapi",
  "visibility": "public",
  "genero": "^4.0.0",
  "root": "com/fourjs/poiapi",
  "main": "PoiApi.42m",
  "programs": ["PoiConvert", "PoiMerge"],
  "dependencies": {
    "java": [
      { "groupId": "org.apache.poi", "artifactId": "poi", "version": "5.2.3" }
    ]
  }
}
```

---

## 4. How fglpkg decides what kind of package this is

There is **no explicit "kind" field** (the legacy `type` key is ignored — see
[§6.8](#68-tooling--legacy-keys)). The kind is *derived* from what the manifest
declares:

- **Has webcomponents** — true when `webcomponents` is non-empty
  (`Manifest.HasWebcomponents`). Triggers the webcomponent walker at pack time.
- **Has BDL content** — true when any of `main`, `root`, `files`, `programs`,
  `bin`, or a Java dependency (in any scope) is present
  (`Manifest.HasBDLContent`). Triggers the per-Genero-major variant fan-out at
  publish time, because compiled BDL is version-specific.

The three practical shapes:

| Shape | `webcomponents` | BDL fields | Published as |
|---|---|---|---|
| **BDL package / library** | absent | present | One `genero<N>` variant per Genero major you build. |
| **Pure webcomponent** | present | absent | A single version-independent web bundle. |
| **Mixed** (BDL wrapper + its companion webcomponent) | present | present | One `genero<N>` variant per major; the unchanged web bundle rides along. |

---

## 5. Parsing & validation rules

`fglpkg.json` is parsed **strictly**. Understanding the rules avoids a class of
confusing errors:

- **Load errors are friendly and named in manifest terms.** When a manifest
  fails to decode, fglpkg translates the raw `encoding/json` error into a message
  phrased in terms of the JSON key (never a Go struct field) — see
  `friendlyLoadError` in
  [internal/manifest/loaderror.go](../internal/manifest/loaderror.go). Because the
  translation happens at the single load point, `publish`, `pack`, `info`, and
  every other command that reads the manifest benefit from it uniformly.
- **Unknown fields are rejected**, not silently ignored. The decoder uses
  `DisallowUnknownFields()`, so a typo anywhere in the tree (e.g. `licence`
  instead of `license`, or a package name placed directly under `dependencies`
  instead of `dependencies.fgl`) fails the load with a message that **names the
  offending field and points at
  [schema/fglpkg.schema.json](../schema/fglpkg.schema.json)**.
- **Type mismatches name the key and the expected shape.** Giving a field the
  wrong JSON type — e.g. a string where `docs` expects an array — yields
  `"<key>: expected <hint>, got <type>"` (for instance *`docs: expected an array
  of strings, got string`*) rather than a raw decoder error mentioning a Go
  struct field. A per-field hint table covers `docs`, `files`, `programs`,
  `keywords`, `include`, `profile`, `webcomponents`, and `bin`.
- **`dependencies` accepts only the keys `fgl` and `java`.** Anything else
  produces a hint: *`Did you mean "dependencies.fgl.<name>"?`* — because the
  most common mistake is nesting package names one level too shallow.
- **Hook events and operations are a closed vocabulary.** Unknown event names
  (`postintsall`), unknown ops, or unknown fields on an operation all fail at
  load time rather than being skipped.
- **The removed `scripts` field** produces a migration error pointing you at
  `hooks`.
- **Round-tripping preserves field order and drops empty buckets.** When
  fglpkg rewrites the file (`fglpkg install <pkg>`, `fglpkg remove`, etc.), it writes 2-space-indented JSON
  in the struct's field order and omits `devDependencies` /
  `optionalDependencies` when they are empty.

Two tiers of validation run on top of parsing:

1. **`Validate()`** — structural sanity, run on install and pack. Requires
   `name` and `version`; checks the `genero` constraint parses; checks Java deps
   have `groupId`/`artifactId`/`version`; checks `bin` names have no path
   separators and paths stay inside the package; checks `root`/`importRoot`
   share a path; validates `include`, `docs` globs, `webcomponents` names, and
   every hook operation.
2. **`ValidateForPublish()`** — everything in `Validate()` **plus** four fields
   that must be non-empty to publish: `description`, `license`, `repository`,
   `author`. All missing fields are reported in one message.

Alongside both sits **`FormatProblems()`**, the single definition of the
*format* rules — a `version` that is not semver, and an fgl dependency whose
version constraint will not parse. `lint`, `pack` and `publish` all read it, so
they cannot disagree about whether a manifest is well-formed: `lint` reports
each problem as an error named for its field, `pack` prints it and stops before
staging, and `ValidateForPublish()` folds it into the publish message. These are
checks on *values*, as against `Validate()`'s checks on structure, so an absent
`version` is reported by `Validate()` and a malformed one here.

> The JSON Schema in [schema/](../schema/fglpkg.schema.json) is purely an
> editor aid for autocomplete and inline hints. The CLI's parser is
> authoritative; if the schema and CLI ever disagree, that is a bug worth
> reporting.

---

## 6. Property reference

Every property below is optional unless marked **Required**. Fields are grouped
by role; within each group the heading gives the JSON key, its type, and a
concise definition, followed by behavior notes.

### 6.1 Identity & registry metadata

#### `name` — string · **Required**
The package's registry identifier — the string consumers put under
`dependencies.fgl` and pass to `fglpkg install <name>`. Must be unique within a
registry.

The name is **canonicalized before validation**: uppercase is lowercased and
each run of `-`, `_`, or `.` is collapsed to a single `-` (the PyPI / PEP 503
rule — see [internal/slug/slug.go](../internal/slug/slug.go), GIS-271), so
`My_Utils`, `my.utils`, and `my-utils` all name the **same package**. The
resulting canonical slug must match `^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$` — **2–64
characters**, lowercase letters, digits, and hyphens only, starting **and**
ending with an alphanumeric.

The shape is enforced at **publish time** (`ValidateForPublish`); the load-time
`Validate` only checks that `name` is non-empty, so a malformed name loads
without complaint but fails `fglpkg publish`.

#### `version` — string · **Required**
The package version in [semver](https://semver.org) form:
`MAJOR.MINOR.PATCH`, optionally with a `-prerelease` and/or `+build` suffix
(e.g. `1.4.0`, `2.0.0-rc.1`). Each publish must use a version that does not
already exist on the registry.

#### `description` — string
One-line summary shown by `fglpkg search` and `fglpkg info`. **Required to
publish.**

#### `author` — string
The author, as a bare name, an email, or `Name <email@example.com>`.
**Required to publish.**

#### `license` — string
An [SPDX identifier](https://spdx.org/licenses/) (e.g. `MIT`, `Apache-2.0`) or
a custom string. `fglpkg init` defaults new manifests to `UNLICENSED`.
**Required to publish.**

#### `repository` — string
URL of the source repository (e.g. `https://github.com/org/repo`).
**Required to publish.**

#### `keywords` — array of string
Free-form tags intended to aid discovery, e.g. `["database", "utilities"]`.
Advisory metadata only — fglpkg does not interpret them, and they are **not
currently matched by `fglpkg search`** (see GIS-268). Duplicate entries are not
rejected; `fglpkg lint` reports them as a warning.

#### `visibility` — string · `"public"` | `"private"`
Who can read the package on the registry. `"public"` (the default when the key
is omitted) means anyone can browse and install; `"private"` restricts it to
members of the owning partner/tenant. **Applied only when the package is first
created** — it is ignored on subsequent publishes. The `fglpkg publish
--public` / `--private` flags override the manifest value for a single publish.

### 6.2 Runtime compatibility

#### `genero` — string (semver constraint)
Declares which Genero BDL **runtime** versions the package is compatible with,
using standard semver constraint syntax:

- `"^4.0.0"` — any 4.x.
- `">=3.20.0 <5.0.0"` — a bounded range.
- `"^3.20.0 || ^4.0.0"` — a union.
- `"*"` or omitted — compatible with any Genero version.

The constraint is parsed and validated at load (`semver.ParseConstraint`); an
unparseable constraint fails validation. Note the JSON key is `genero`, not
`geneoConstraint` (the Go field is `GeneroConstraint`).

`fglpkg search` reads this constraint (the latest published version's) to
annotate each result as compatible (`✓`), incompatible (`✗`), or unknown (`?`)
against your running Genero version — override the compared version with
`fglpkg search <term> --genero <version>`. The annotation is advisory: nothing
is hidden or reordered, and a package with no `genero` constraint simply grades
`?`.

#### `characterEncoding` — string (IANA charset name)
Records the character set the package's compiled **code** (`.42m` / `.42f`)
carries, for example `"US-ASCII"`, `"UTF-8"` or `"ISO-8859-15"`. String
resources are recorded separately, in
[`stringResourceEncodings`](#stringresourceencodings--object-path--charset).

This matters because `fglcomp` and `fglform` write string literals into the
compiled output in the encoding of the build locale. A package built under
UTF-8 and consumed under ISO-8859-15 produces mojibake — or, worse, silently
wrong string lengths.

`fglpkg pack` records this field only when the staged artifacts **prove** it,
and leaves it absent otherwise:

| Evidence in the staged artifacts | Recorded |
|---|---|
| Every code artifact has no byte ≥ `0x80` | `US-ASCII` |
| A form's high bytes decode as UTF-8 | `UTF-8` |
| A pure-ASCII `.4gl`, and everything it `&include`s, sits beside each `.42m` | `US-ASCII` |
| Anything else | nothing — `install` then performs no check |

The reason the rules are shaped that way, measured against Genero 6.00.01:

- A **`.42m`'s own structure** contains bytes ≥ `0x80` (opcode operands, the
  embedded source-path length). Of 99 real modules compiled from pure-ASCII
  sources, only 21 had none — so no high byte proves the text is ASCII, and a
  high byte proves nothing at all. The file is byte-identical across build
  locales, so it records no charset of its own.
- A **`.42f` is classified by its own bytes**, like a `.42s`: the form's
  content is its source's bytes copied through. Its XML prolog is NOT read as
  evidence, because it names the build locale and never the content — the same
  UTF-8 `.per` compiled under `en_US.UTF-8`, `LANG=C` and `en_US.ISO8859-15`
  gives identical *text* bytes and prologs of `UTF-8`, `ASCII` and
  `ISO-8859-15`. A prolog that contradicts the content is not reported either:
  `fglrun` uses a form's bytes as stored whatever the prolog says, and the
  front ends never read the file — `fglrun` parses it and sends an AUI tree.
- The **`.4gl` beside a `.42m`** is what can prove it ASCII, since `fglcomp`
  copies literal bytes straight through. Two things break that, so both are
  checked: `&include` files are followed recursively, in every separator
  spelling `fglcomp` accepts — a sweep of every ASCII byte through the three
  separator positions found exactly four: space, tab, form feed and carriage
  return, in any of them, with an unresolvable one proving nothing because
  `fglcomp` also searches `-I` paths `pack` cannot know; and a source much
  newer than its module is not believed to be the one it was built from. The converse does not hold either — a `.4gl` may carry
  UTF-8 comments that never reach the p-code — so a non-ASCII source yields no
  value rather than an error.

`pack` never consults the build environment. Falling back to `fglrun -i` where
the bytes were undecidable meant byte-identical artifacts installed everywhere
when packed under `LANG=C` and were refused by ISO-8859-15 consumers when
packed under `en_US.UTF-8`.

**Declare the field** when your package carries non-ASCII code text that `pack`
cannot prove. A declaration is cross-checked only against a contradiction that
is actually provable — a form whose own bytes decode as UTF-8 under a
declaration that is not UTF-8 — and the error names the file. Declaring `US-ASCII` for a
package whose p-code holds a structure high byte is correct and accepted, as is
declaring it beside a UTF-8 `.42s`.

On the consuming side, `fglpkg install` refuses a package whose
`characterEncoding` differs from the local Genero charmap (`fglrun -i`), naming
both. Three cases are deliberately quiet:

- **`US-ASCII`** is never checked. ASCII-7 is a subset of every charset Genero
  supports, which is why shipping pure-ASCII code is the recommended practice
  for a public package.
- **An absent field** installs without comment.
- **An unreadable environment** (no `fglrun`, or no charmap reported) warns
  instead of refusing.

`fglpkg install --force-character-encoding` installs a mismatch anyway, with a
warning. Name the command, not just the flag: `fglpkg update` rejects the bare
flag.

#### `stringResourceEncodings` — object (path → charset)
Names the character set of each compiled string resource (`.42s`) that carries
non-ASCII text, keyed by the file's path inside the archive.

```jsonc
{
  "characterEncoding": "US-ASCII",
  "stringResourceEncodings": {
    "res/Messages.utf8.42s": "UTF-8",
    "res/Messages.latin9.42s": "ISO-8859-15"
  }
}
```

`pack` derives this: unlike a `.42m`, a `.42s` is a clean container whose byte
scan is reliable — an ASCII resource has no high byte, a UTF-8 one decodes as
UTF-8, an 8-bit one does not — and its bytes are the same whatever locale
`fglmkstr` ran under. An ASCII resource constrains nothing and is omitted.

It is **per file and advisory**. A package may ship one resource per language
and charset for the consumer to select at runtime, so no single package-wide
value could describe the set, and `install` **warns** about a resource this
environment cannot read rather than refusing the package — the consumer may be
about to select a different one. The mismatch is real (a `.42s` is used as its
bytes stand, with no transcoding), it is simply not the package's fault.

Declare an entry for a resource whose 8-bit charset the bytes cannot name:
`ISO-8859-1` and `ISO-8859-15` are indistinguishable. A declaration the bytes
disprove fails the pack.

#### `lengthSemantics` — string (`"char"` | `"byte"`)
Declares the `FGL_LENGTH_SEMANTICS` a consumer must use. Unlike
`characterEncoding` this **cannot be derived** — it is a property of the code's
behaviour, not of its bytes. A `FOR` loop over `getCharAt`, or a sorting
routine, may produce nonsense under the wrong setting while the bytes look
identical. So it is author-declared only, and omitting it means "no
constraint".

Two validation rules:

- An unrecognised value is rejected rather than ignored, because a typo that
  silently degraded to "no constraint" is exactly what this field exists to
  prevent.
- `"char"` cannot be combined with a characterEncoding **known to be
  single-byte**. The Genero runtime reports `FGL_LENGTH_SEMANTICS=CHAR` as
  `BYTE` under a single-byte charmap, so such a declaration states a
  constraint that no consumer environment could ever satisfy. Only charsets
  `fglpkg` positively knows to be single-byte are rejected — the two halves of
  Genero's own `$FGLDIR/etc/charmap.alias`. A multibyte charset such as `GBK`,
  `GB18030`, `EUC-KR` or `Big5-HKSCS` is satisfiable and accepted, and a
  charset `fglpkg` has never heard of is accepted too, because not
  recognising a name is not evidence that it is single-byte.
  `US-ASCII` is exempt, and that is the common case: `characterEncoding`
  describes the package's **code**, and ASCII-7 code is a subset of every
  charset including the multibyte ones, so it constrains no consumer charmap —
  which is why `install` skips it. ASCII code that walks a UTF-8 `.42s` string
  with `getCharAt` legitimately needs `"char"`, and a UTF-8 consumer satisfies
  both.

Note the interaction this implies: declaring `"char"` restricts your package to
multibyte-charset consumers. That is sometimes exactly right, and sometimes an
unintended lockout — an application on Informix uses BYTE semantics even under
UTF-8, so a package pinned to `"char"` cannot be used there.

### 6.3 Entry points & runnable content

#### `main` — string
The primary `.42m` entry point for the package. Advisory metadata identifying
the module a consumer would typically `IMPORT` first. Its presence also marks
the manifest as having BDL content (see [§4](#4-how-fglpkg-decides-what-kind-of-package-this-is)).

#### `programs` — array of string
Module names (**without** the `.42m` extension) that contain a `MAIN` block and
can therefore be launched with `fglpkg bdl <program>`. Example:
`["PoiConvert", "PoiMerge"]`. Listing a program here is
what makes it discoverable via `fglpkg bdl --list`.

An entry is resolved **relative to `root`**, so a module that does not sit
directly under `root` is named with its path: a package with `root` `"."` whose
demo is staged at `examples/PinPadDemoController.42m` declares
`["examples/PinPadDemoController"]`, and that is also the name `fglpkg bdl`
takes. Write the path relative to `root`, not to the archive — under
`"root": "src"` a module at `src/demo/Prog.42m` is `["demo/Prog"]`, because
`bdl` looks under `root` for whatever you declare.

With [`importRoot`](#importroot--string) the `root` to count from is the
**shipped** one, not the one in your source tree: `importRoot` strips its
prefix from the archive, and the published manifest's `root` is rewritten to
its path relative to `importRoot`. Under `"root": "build/bin"` and
`"importRoot": "build"`, a module at `build/bin/demo/Prog.42m` ships as
`bin/demo/Prog.42m` with a shipped `root` of `"bin"` — so the entry is still
`["demo/Prog"]`, and spelling it `["bin/demo/Prog"]` is what `bdl` cannot
launch.

A bare name is still matched by basename wherever the module sits, because it
is also what keeps a module out of the merged library root (see
[`generoPackages`](#generopackages--array-of-string)). That leniency is for
classification only: `fglpkg bdl` can launch a bare name only when the module
really is directly under `root`.

#### `webcomponents` — array of string
The `COMPONENTTYPE` names this package provides to Genero forms. Each name must
match the Genero `COMPONENTTYPE` lexical rule `^[A-Za-z0-9][A-Za-z0-9_-]*$`
(digit-leading names like `3DChart` are valid) and must be unique in the list.
Each name corresponds to a source directory `webcomponents/<NAME>/` containing
at least `<NAME>.html`. When present, the array must have at least one entry.
May be combined freely with the BDL fields to ship a wrapper module alongside
its companion component (a "mixed" package).

#### `generoPackages` — array of string
The Genero `PACKAGE` namespace(s) this package's library modules provide (e.g.
`["com.fourjs.db"]`), recorded so a consumer can materialize a PACKAGE-correct
merged `FGLLDPATH` root without re-reading source. **Normally you do not set
this** — it is computed automatically at `pack` / `publish` from the shipped
modules' namespace directory layout (a compiled module's directory mirrors its
`PACKAGE`); an author may declare it explicitly only as an override. Out-of-namespace
modules (MAIN programs, tests, and examples listed in `programs`) and flat-root
modules never contribute a namespace. See
[specs/package-layout-materialized-root.md](../specs/package-layout-materialized-root.md).

### 6.4 Packaging layout

These fields control **which files land in the published archive and where**.
They are used by `fglpkg pack` / `fglpkg publish`; consumers never see most of
them (see the round-trip note under `importRoot`).

#### `root` — string
Base directory, relative to the manifest, under which fglpkg looks for package
files. Defaults to `"."`. The file walk that applies the `files` patterns is
rooted here. Presence marks the manifest as BDL content.

#### `files` — array of string (globs)
Glob patterns selecting the files to include in the published zip, applied while
walking `root`. A pattern **without** a `/` is matched against each file's
**basename** at any depth (e.g. `*.42m`). A pattern **containing** a `/` is
**path-scoped** — matched against the file's path **relative to `root`**, where
`*` stays within one path segment and `**` spans any number of segments (e.g.
`tests/*.4gl`, `com/**/*.42m`); a leading `/` is accepted and anchors at `root`.
When omitted, the default is `["*.42m", "*.42f", "*.sch"]` (compiled modules,
compiled forms, and schema files). Files can additionally
be excluded with a `.fglpkgignore` file — note its patterns are relative to the
**project root**, whereas `files` path-patterns are relative to `root`.

One name is reserved and is never packed, whatever `files` or `.fglpkgignore`
say: **`.fglpkg-installed`** at the **archive root**. That file is fglpkg's own
record of what it installed into a package directory, and the installer relies
on being its only writer — so a zip carrying one has that entry skipped at
extraction too, with a warning, rather than the install failing. You would only
ever hit this by packing a directory that was itself installed (a broad glob
such as `["*"]` sweeps it up); pack from source instead.

Note that "archive root" means after `importRoot` is stripped, which is not the
same as the project root: with `importRoot: "dist"`, it is `dist/.fglpkg-installed`
that is reserved. A file of that name landing anywhere else in the archive, such
as `docs/.fglpkg-installed`, is ordinary content and ships normally. The match
ignores case, because the filesystems these archives are extracted onto usually
do.

#### `importRoot` — string
The directory whose *contents* become the **archive root**. Files packaged from
under it are stored relative to it, so the package namespace sits at the
`FGLLDPATH` root after install. For example, with `importRoot: "lib"`,
`lib/com/fourjs/x/M.42m` is archived as `com/fourjs/x/M.42m`.

Constraints and behavior:
- Must be a safe relative path (no absolute paths, no `..` escape).
- `root` and `importRoot` must lie **on the same path** — one must contain the
  other (e.g. `root: "."` with `importRoot: "lib"`, or `root: "lib/com/x"` with
  `importRoot: "lib"`). A disjoint pair is rejected because it could never
  rebase any file.
- Defaults to `"."` (no rebasing).
- **On publish, the shipped manifest is rewritten to describe the post-strip
  layout**: `root` is rebased to its path relative to `importRoot` *when it can
  be* — only when `root` sits under `importRoot` — and both `importRoot` and
  `include` are dropped (they have already been applied to the staged archive).
  This is why consumers rarely see these keys.
- `bin` and `profile` paths are rewritten alongside it, each derived from where
  its file actually landed in the archive, so the shipped manifest stays
  self-consistent in **both** nesting orders. In the `root: "."` /
  `importRoot: "lib"` shape `root` cannot be rebased (the result would escape),
  so it is left as `"."` and the `bin` path loses its `lib/` prefix instead.
  Without that, a shipped `bin` pointed at a file the archive did not contain
  and the package failed to install.

#### `include` — array of string
Extra project files to fold into the **top of the archive root** (i.e. the top
of `importRoot`), each stored under its **basename**. Use this for files that
live outside `root` but must ship at the package root. Each entry must be a safe
relative path. Like `importRoot`, `include` is stripped from the published
manifest.

#### `docs` — array of string (globs)
Glob patterns selecting documentation files to include in the published zip,
e.g. `["README.md", "docs/**/*.md"]`. Supports `**` to match any number of
directory levels. **There is no default** — documentation is included only when
you declare it. Installed docs are browsable with `fglpkg docs`.

#### `bin` — object (map: command name → script path)
Executable scripts shipped with the package so consumers can run them after
install. Keys are command names; values are script paths **relative to `root`**
— the same base as `files` and `profile` — e.g. with `root: "src"`,
`{ "migrate": "scripts/migrate.sh" }` means `src/scripts/migrate.sh`. Rules:
- A command name must be non-empty and must **not** contain path separators
  (`/` or `\`).
- A script path must be a safe relative path inside the package.
- Declared `bin` scripts are **always** included in the archive, even if a
  `.fglpkgignore` pattern would otherwise exclude them — dropping a declared
  script would silently break the package. Scripts are marked executable on
  install.
- `fglpkg run <command>` resolves the script under `root` in both the current
  project and any installed package, so a package that sets `root` runs the
  same way it packs.

#### `profile` — array of string
Genero **configuration files** (`FGLPROFILE` entries) this package ships, as
paths **relative to `root`**, e.g. `["profiles/poiapi.4gp"]`. These are file
paths — **not** glob patterns and **not** directories.

- Declared profiles are **always** included in the published archive, even when
  the `files` globs would not match them (the default globs never do). A declared
  profile that cannot be found fails `pack` fast, because a profile missing from
  the archive would silently break the installed package.
- After install, `fglpkg env` puts each shipped file on **`FGLPROFILE`** *ahead
  of* any existing value. Genero applies `FGLPROFILE` entries left to right with
  the **last one winning**, so a project- or user-level profile still overrides a
  package's defaults. (`fglpkg env` emits packages back-to-front so this ordering
  holds across scopes — see the [user guide](user-guide.md#profile).)
- On publish, the shipped manifest's `profile` paths are rewritten to their
  archive-relative form so the installed copy resolves.
- Duplicate entries are not rejected; `fglpkg lint` reports them as a warning.

### 6.5 Dependencies

fglpkg has three dependency **scopes**, each with the same shape (a bucket
containing `fgl` and/or `java`). A given package name lives in **exactly one**
scope — the `add`/`remove` helpers move it rather than duplicating it.

#### `dependencies` — dependency bucket
**Production** dependencies: required at runtime by anyone who installs this
package. Pulled in transitively.

#### `devDependencies` — dependency bucket
**Development-only** dependencies for the *root project* — test harnesses,
linters, and similar tooling. They are installed for the root project but are
**never pulled in transitively** when another project depends on this package,
and they are **stripped from the published manifest** entirely (so consumers
never see your private tooling choices). Skipped by `fglpkg install
--production`.

#### `optionalDependencies` — dependency bucket
Installed like production dependencies, but a failure to resolve or download one
only emits a **warning** instead of aborting the install. Their transitive
dependencies inherit the same optional tolerance.

#### The dependency bucket shape

Each bucket is an object with two optional keys:

```json
{
  "fgl": {
    "myutils": "^1.0.0",
    "dbtools": ">=2.1.0 <3.0.0"
  },
  "java": [
    { "groupId": "org.apache.poi", "artifactId": "poi", "version": "5.2.3" }
  ]
}
```

- **`fgl`** — a map of BDL package name → dependency spec. The spec is usually a
  semver **constraint** string accepting the usual operators (`^`, `~`, ranges,
  `||`, exact pins). It may instead be an **object** to pin the package to a
  specific source registry (see [§6.10](#610-registries--default-registry)):

  ```json
  "fgl": {
    "dbtools": "^2.0.0",
    "utils":   { "version": "^1.0.0", "registry": "acme" }
  }
  ```

  The object form takes a required `version` (same constraint syntax) and an
  optional `registry` naming a [declared registry](#610-registries--default-registry).
  A pin restricts that package to the named repository, disambiguating a name that
  would otherwise collide across registries.
- **`java`** — an array of [Java dependency objects](#66-java-dependency-object),
  resolved from Maven Central by default.

No other keys are allowed inside a bucket; putting a package name directly under
`dependencies` (rather than `dependencies.fgl`) is the classic mistake the
parser catches with a hint.

### 6.6 Java dependency object

Each entry in a bucket's `java` array declares a JAR by Maven coordinates.

#### `groupId` — string · **Required**
The Maven groupId, e.g. `com.google.code.gson`.

#### `artifactId` — string · **Required**
The Maven artifactId, e.g. `gson`.

#### `version` — string · **Required**
The **exact** Maven version, e.g. `2.10.1`. Version *ranges are not supported*
for Java dependencies — pin a single version.

#### `checksum` — string
Optional SHA-256 hex digest of the JAR. When present, the downloaded JAR is
verified against it before use. When absent, the download from Maven Central is
trusted without an integrity check.

#### `jar` — string
Optional override of the computed JAR filename. Defaults to
`<artifactId>-<version>.jar`.

#### `url` — string
Optional override of the download URL entirely — the highest-precedence source
for this one JAR. Useful for a one-off non-standard location. When omitted,
fglpkg builds the standard Maven2 layout URL from the coordinates against the
configured [Maven mirror](#69-maven-mirror-for-jar-downloads), falling back to
Maven Central (`https://repo1.maven.org/maven2/...`) when no mirror is set. To
route **all** JARs through an internal mirror, prefer the top-level
[`mavenMirror`](#69-maven-mirror-for-jar-downloads) rather than a per-dependency
`url`.

### 6.7 Lifecycle hooks

#### `hooks` — object (map: event → array of operations)
Declares steps to run on well-known lifecycle events. The vocabulary is an
**intentionally closed set of declarative operations** — arbitrary shell
commands are *not* supported, because shell-based hooks are the dominant
supply-chain attack vector in mainstream package managers.

Hooks run on the **project (consumer) manifest**, not on dependency manifests,
and always execute with the **project root** as the working directory. A failure
in any operation aborts the surrounding command; later operations in the same
hook are skipped.

**Events** (each maps to an ordered list of operations):

| Event | When it fires |
|---|---|
| `preinstall` | Before `fglpkg install` starts resolving packages. |
| `postinstall` | After every dependency has been installed. |
| `prepublish` | Before `fglpkg publish` builds the zip. |
| `postpublish` | After `fglpkg publish` finishes the registry update. |
| `preuninstall` | Before `fglpkg remove` deletes a package. |

**Operations** (the closed vocabulary; each object needs an `op` key):

- **`copy-files`** — copy a file, a directory tree, or every match of a glob.
  Requires `from` (a relative path or glob using `*`, `?`, `[…]`) and `to` (a
  relative destination directory, created if missing, or a single-file
  destination). The `path` field is not valid here.
- **`mkdir`** — create a directory and its parents. Requires `path`. It is a
  no-op if the directory exists and fails if the path exists as a file. The
  `from`/`to` fields are not valid here.

All of `from`, `to`, and `path` must be **safe relative paths** — absolute
paths and `..` traversal are rejected at manifest load time.

```json
{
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

> More operations (`fetch-jar`, `compile-bdl`) are planned; the schema is
> designed so they can be added without breaking existing manifests.

### 6.8 Tooling & legacy keys

#### `$schema` — string
An optional reference to the JSON Schema so editors provide autocomplete and
inline validation (see [§8](#8-editor-integration)). fglpkg itself never
validates or uses this field — it exists only so the strict parser does not
reject manifests that opt into editor tooling. Preserved on round-trip.

#### `type` — string · deprecated / accepted-but-ignored
Older manifests set `"type": "webcomponent"` to flag a pure-webcomponent
package. The package kind is now *derived* (see
[§4](#4-how-fglpkg-decides-what-kind-of-package-this-is)), so this field plays
no role in validation, packing, or publish. It is preserved on round-trip for
backward compatibility but should be **omitted on new manifests**.

#### `scripts` — removed
The previous `scripts` field was defined but never executed and has been
removed. A manifest that still uses it fails to load with an error pointing at
`hooks`. Convert each entry to a declarative hook operation.

### 6.9 Maven mirror for JAR downloads

By default, Java/JAR dependencies (§6.6) are fetched from public Maven Central
(`https://repo1.maven.org/maven2`). The top-level **`mavenMirror`** reroutes
those downloads to an internal Maven repository — typically a JFrog Artifactory
Maven *remote* (proxy) or *virtual* repository. This is the recommended setup
for environments where nothing may be pulled directly from a public source.

An Artifactory Maven repo serves the identical Maven2 layout, so only the base
URL changes — the per-JAR path is built from the coordinates exactly as before.

#### `mavenMirror` — object

| Key | Type | Required | Description |
|-----|------|----------|-------------|
| `url` | string | **Yes** | Base URL of the Maven repository serving the standard Maven2 layout, e.g. `https://artifactory.acme.example/artifactory/libs-release`. Replaces the `https://repo1.maven.org/maven2` prefix. |
| `auth` | string | No | Auth scheme against the mirror: `bearer` (default), `basic`, `apikey`, or `anonymous`. |

```json
{
  "name": "salesapp",
  "version": "2.3.0",
  "mavenMirror": {
    "url": "https://artifactory.acme.example/artifactory/libs-release",
    "auth": "bearer"
  },
  "dependencies": {
    "java": [
      { "groupId": "com.google.code.gson", "artifactId": "gson", "version": "2.10.1" }
    ]
  }
}
```

With the mirror above, `gson` is fetched from
`https://artifactory.acme.example/artifactory/libs-release/com/google/code/gson/gson/2.10.1/gson-2.10.1.jar`.

**Credentials stay separate.** `mavenMirror` carries no secrets. The mirror is
authenticated through the same credential store as your other repositories, not
a per-URL login. Declare the Artifactory base — any URL that is a path prefix of
the mirror, typically `https://artifactory.acme.example/artifactory` — as a
[`registries`](#registries--array) entry and authenticate it:

```bash
fglpkg login --registry acme --token <access-token>
```

The stored credential is matched onto the mirror by **URL prefix**, so it covers
every repository nested under that base — including this Maven mirror — and JAR
downloads pick it up automatically. (There is no `fglpkg login <url>` form;
credentials are always keyed by a configured registry.) A committed `mavenMirror`
plus a committed `registries` entry therefore gives teammates the
"clone → `login --registry` → install just works" flow without re-declaring the
mirror.

Make sure the mirror's `auth` scheme matches how that registry was logged in — a
`bearer` mirror needs a token login (`--token`), a `basic` mirror needs
`--user`/`--password`. A mismatch resolves to no headers and the download falls
back to anonymous.

**Resolution precedence** (highest first):

1. A per-dependency [`url`](#url--string) override (wins for that one JAR).
2. The `FGLPKG_MAVEN_URL` environment variable — overrides only the base URL.
3. This committed project `mavenMirror` (team-shared, in `fglpkg.json`).
4. The per-user global `mavenMirror` in `~/.fglpkg/config.json`.
5. Public Maven Central, anonymously (when none of the above is set — behavior
   is unchanged from having no mirror configured).

The resolved mirror URL is recorded in `fglpkg-lock.json`, so a change to
`FGLPKG_MAVEN_URL` or the `mavenMirror` block takes effect on the next
re-resolution (`fglpkg update`, or an `install` that changes the dependency set)
— a locked `install` reuses the URL already pinned in the lockfile.

An authentication failure against the mirror (HTTP 401/403) is a hard error, so
a mis-scoped token is reported rather than silently treated as "not found".
### 6.10 Registries & default registry

These two keys let a project draw packages from — and publish to — package
repositories **in addition to** the built-in Genero Intelligence (GI) registry,
most commonly a team's own JFrog Artifactory. Because they live in the committed
`fglpkg.json`, a clean clone resolves against the right repositories with no
per-developer machine setup — the same role `.npmrc` / `NuGet.config` play for
npm / NuGet. They carry **no secrets**: credentials are stored separately, per
developer, in `~/.fglpkg/credentials.json` (written by `fglpkg login`).

The full behaviour — routing, the collision guard, publishing — is described in
the [Secondary Package Repositories](../README.md#secondary-package-repositories-jfrog-artifactory)
section of the README and in
[specs/artifactory-secondary-repository.md](../specs/artifactory-secondary-repository.md);
this reference covers only the manifest keys.

#### `registries` — array of registry descriptors
Additional repositories consulted alongside the built-in GI registry. The
effective set is a cascade, in **increasing** precedence: built-in GI → the
machine-wide `~/.fglpkg/config.json` → this project `registries` array. Entries
merge by `name`, so a project entry can retarget or extend a global one. Each
descriptor has these fields:

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | string | **Yes** | Logical id used in `--registry`, credential lookup, and dependency `registry` pins. |
| `type` | string | **Yes** | `"genero"` or `"artifactory"`. (Only the built-in `gi` may be `genero`.) |
| `url` | string | **Yes** | Base URL, including any context path (e.g. `https://artifactory.acme.example/artifactory`). |
| `repoKey` | string | For `artifactory` | The Artifactory **generic** repository key. |
| `priority` | integer | **Yes** | Lower is queried first; must be unique across the set. Ordering/diagnostics only — **not** a precedence tiebreak when a name collides. |
| `auth` | string | No | `bearer` (default) \| `basic` \| `apikey` \| `anonymous`. |
| `packages` | string[] | No | Glob allow-list (e.g. `["acme-*"]`); names outside it are never queried against this repo. |

```json
{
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

Rather than editing this array by hand, `fglpkg registry add <name> <url> …
--local` writes a validated entry into `fglpkg.json` (omit `--local` to write
the global `~/.fglpkg/config.json` instead), and `fglpkg registry list` shows the
effective set with each entry's `SOURCE` (`builtin` / `global` / `project`).

#### `defaultRegistry` — string
Logical name of the repository that `fglpkg publish` targets when no `--registry`
flag is given (and `FGLPKG_PUBLISH_REGISTRY` is unset). Lets a team that publishes
to its own Artifactory avoid passing `--registry` every time. **Publish-only**: it
does not change which repository packages are *consumed* from. Omit it (or use
`"gi"`) to publish to the GI registry.

#### `defaultConsumeRegistry` — string
Logical name of the repository that `install`, `update`, `search`, `info`, and
`outdated` resolve from when no `--registry` flag is given (and
`FGLPKG_CONSUME_REGISTRY` is unset). Committed with the project, so a clean clone
consumes from the team's repository with no per-developer setup — only
`fglpkg login` remains per-developer. Omit it to consult every configured
repository (the default).

Intended for the case where your Artifactory **proxies everything**, public
packages included: every public name then exists in both GI and the mirror, and
the collision guard would otherwise fire on all of them.

**Exclusion, not precedence.** Only the named repository is consulted, so a name
present in two repositories is never silently tie-broken; there is deliberately no
"higher-priority repository wins" mode. A package missing from it is a clear
not-found naming that repository, never a silent fallback elsewhere.

Overridden, strongest first, by `--registry <name>` (that command), a
per-dependency `registry` pin (that dependency), and a lockfile-recorded source
(that locked package). Write it with
`fglpkg registry add <name> <url> --local --consume-default`, and see which
repository serves it in `fglpkg registry list`'s `DEFAULT` column.

```json
{
  "registries": [ { "name": "acme", "type": "artifactory", "url": "…", "repoKey": "…" } ],
  "defaultConsumeRegistry": "acme"
}
```

#### Not manifest fields: policy and credentials

Signature enforcement (`signing.enforce`), the update-check preferences
(`updateCheck`, `updateCheckInterval`), and credentials/tokens are **user/global**
settings and are deliberately **not** `fglpkg.json` fields. A checked-in project
config may steer *where* dependencies come from (the routing fields above) but
must never weaken *your* signature enforcement or carry secrets — so those live
only in `~/.fglpkg/config.json` (or `FGLPKG_SIGNING`) and
`~/.fglpkg/credentials.json` (written by `fglpkg login`). Naming one of them in
`fglpkg.json` is rejected on load with a hint pointing at where it belongs. See
the precedence and routing-vs-policy split in the
[user guide](user-guide.md#precedence-and-merge-across-all-config).

---

## 7. Worked examples

### A consuming application

```json
{
  "name": "salesapp",
  "version": "2.3.0",
  "description": "Internal sales order application",
  "author": "ACME Dev Team",
  "license": "UNLICENSED",
  "dependencies": {
    "fgl": {
      "dbtools": "^2.0.0",
      "reportkit": "~1.4.0"
    },
    "java": [
      { "groupId": "com.google.code.gson", "artifactId": "gson", "version": "2.10.1" }
    ]
  },
  "devDependencies": {
    "fgl": { "ggc-test": "^1.0.0" }
  }
}
```

### A publishable BDL library with a namespaced layout

```json
{
  "$schema": "https://fglpkg.io/schema/v1/fglpkg.schema.json",
  "name": "poiapi",
  "version": "1.2.0",
  "description": "Apache POI wrapper for Genero BDL",
  "author": "Jane Developer <jane@example.com>",
  "license": "MIT",
  "repository": "https://github.com/org/poiapi",
  "keywords": ["office", "xlsx", "poi"],
  "visibility": "public",
  "genero": "^4.0.0",
  "root": "lib/com/fourjs/poiapi",
  "importRoot": "lib",
  "main": "PoiApi.42m",
  "programs": ["PoiConvert"],
  "files": ["*.42m", "*.42f", "*.sch"],
  "docs": ["README.md", "docs/**/*.md"],
  "bin": { "poi-migrate": "scripts/migrate.sh" },
  "dependencies": {
    "java": [
      { "groupId": "org.apache.poi", "artifactId": "poi", "version": "5.2.3" }
    ]
  }
}
```

Here `importRoot: "lib"` strips the `lib/` prefix so the archive stores
`com/fourjs/poiapi/PoiApi.42m` at its root; after install the namespace resolves
directly on `FGLLDPATH`.

### A pure webcomponent package

```json
{
  "name": "chart-3d",
  "version": "1.0.0",
  "description": "3D chart widget for Genero forms",
  "author": "Jane Developer",
  "license": "MIT",
  "repository": "https://github.com/org/chart-3d",
  "webcomponents": ["3DChart"],
  "dependencies": {
    "fgl": { "wc-theme-base": "^1.0.0" }
  }
}
```

### A mixed package (BDL wrapper + companion webcomponent)

```json
{
  "name": "chart-3d",
  "version": "1.0.0",
  "description": "3D chart widget with a typed BDL wrapper",
  "author": "Jane Developer",
  "license": "MIT",
  "repository": "https://github.com/org/chart-3d",
  "genero": "^4.0.0",
  "main": "chart_3d.42m",
  "programs": ["Chart3dDemo"],
  "webcomponents": ["3DChart"]
}
```

---

## 8. Editor integration

Point your editor at [schema/fglpkg.schema.json](../schema/fglpkg.schema.json)
for autocomplete, hover docs, and inline validation. The simplest way is to add
a `$schema` reference to the manifest itself:

```json
{
  "$schema": "https://fglpkg.io/schema/v1/fglpkg.schema.json",
  "name": "myproject",
  "version": "0.1.0"
}
```

Until the canonical URL is hosted, point at the local file
(`"./schema/fglpkg.schema.json"`) or configure a workspace-wide mapping in
`.vscode/settings.json` / your JSON language server. See
[schema/README.md](../schema/README.md) for per-editor setup (VS Code,
JetBrains, Neovim/LSP).

Remember that the schema is only an editor aid — the CLI's strict parser is the
authority (see [§5](#5-parsing--validation-rules)).

---

## 9. Field summary table

| Key | Type | Required | Role |
|---|---|---|---|
| `name` | string | **Yes** | Registry identifier. |
| `version` | string | **Yes** | Semver version. |
| `description` | string | Publish | One-line summary. |
| `author` | string | Publish | Author. |
| `license` | string | Publish | SPDX or custom license. |
| `repository` | string | Publish | Source repo URL. |
| `keywords` | string[] | No | Search/discovery tags. |
| `visibility` | `"public"`\|`"private"` | No | Registry visibility (first publish only). |
| `genero` | string | No | Genero runtime semver constraint. |
| `characterEncoding` | string | No | IANA charset the compiled **code** carries. Recorded by `pack` only when the artifacts prove it; declare it otherwise. Ships in `fglpkg-encoding.json` inside the archive, not in the shipped manifest. |
| `stringResourceEncodings` | object | No | Charset of each `.42s` carrying non-ASCII text, per file. Derived by `pack`; advisory — `install` warns, never refuses. |
| `lengthSemantics` | string | No | `"char"` or `"byte"` — the `FGL_LENGTH_SEMANTICS` a consumer must use. Author-declared only. |
| `main` | string | No | Primary `.42m` entry point. |
| `programs` | string[] | No | Modules with `MAIN`, runnable via `fglpkg bdl`. |
| `webcomponents` | string[] | No | `COMPONENTTYPE` names provided. |
| `generoPackages` | string[] | No | Genero `PACKAGE` namespaces provided; normally auto-computed at pack/publish. |
| `root` | string | No | Base dir for package files (default `.`). |
| `importRoot` | string | No | Dir whose contents become the archive root. |
| `files` | string[] | No | Globs to package (default `*.42m`,`*.42f`,`*.sch`). |
| `include` | string[] | No | Extra files folded into the archive root by basename. |
| `docs` | string[] | No | Globs of docs to package (no default). |
| `bin` | map | No | Command name → script path, relative to `root`. |
| `profile` | string[] | No | `FGLPROFILE` config files to ship; always packed, placed ahead of any existing `FGLPROFILE`. |
| `dependencies` | bucket | No | Production deps (`fgl` + `java`). |
| `devDependencies` | bucket | No | Dev-only deps; not transitive; stripped on publish. |
| `optionalDependencies` | bucket | No | Best-effort deps; failure warns. |
| `hooks` | map | No | Declarative lifecycle operations. |
| `mavenMirror` | object | No | Maven mirror (`url` + `auth`) for JAR downloads; overrides Maven Central. |
| `registries` | array | No | Extra package repositories (e.g. Artifactory); committed, no secrets. |
| `defaultRegistry` | string | No | Default `publish` target when `--registry` is omitted (publish-only). |
| `defaultConsumeRegistry` | string | No | Default repository `install`/`update`/`search`/`info`/`outdated` resolve from when `--registry` is omitted. |
| `$schema` | string | No | Editor schema reference (ignored by fglpkg). |
| `type` | string | No | **Deprecated**, accepted-but-ignored. |

*Buckets* (`dependencies`, `devDependencies`, `optionalDependencies`) each
contain `fgl` (name → semver constraint, or a `{ "version", "registry" }` object
to source-pin) and/or `java` (array of Maven-coordinate objects with `groupId`,
`artifactId`, `version`, and optional `checksum`, `jar`, `url`).

---

*This document reflects the manifest as implemented in
[internal/manifest/manifest.go](../internal/manifest/manifest.go) and
[schema/fglpkg.schema.json](../schema/fglpkg.schema.json). If you change the
`Manifest` struct or the schema, update this reference too.*
