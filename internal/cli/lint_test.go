package cli

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/4js-mikefolcher/fglpkg/internal/manifest"
)

// writeLintProject materializes files under a fresh temp dir and Chdirs into
// it, so the cwd-relative staging walks (buildPackageZip, loadIgnore, …) run
// against the fixture. Returns the project dir.
func writeLintProject(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for rel, content := range files {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	origDir, _ := os.Getwd()
	t.Cleanup(func() { _ = os.Chdir(origDir) })
	if err := os.Chdir(dir); err != nil {
		t.Fatalf("chdir: %v", err)
	}
	return dir
}

// loadLintReport loads the fixture manifest and runs the full lint pass.
func loadLintReport(t *testing.T) *manifest.Report {
	t.Helper()
	m, err := manifest.Load(".")
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	return lintManifest(m, ".")
}

// warningFields collects the Field of every warning diagnostic.
func warningFields(r *manifest.Report) []string {
	var out []string
	for _, d := range r.Warnings() {
		out = append(out, d.Field)
	}
	return out
}

func contains(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

func TestLintCleanManifest(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{
  "name": "clean",
  "version": "1.0.0",
  "description": "A clean package",
  "license": "MIT",
  "repository": "https://github.com/acme/clean",
  "author": "Acme",
  "dependencies": { "fgl": {} }
}`,
		"Main.42m": "MAIN\nEND MAIN\n",
	})
	r := loadLintReport(t)
	if r.HasErrors() {
		t.Errorf("clean manifest should have no errors, got %+v", r.Errors())
	}
	if len(r.Warnings()) != 0 {
		t.Errorf("clean manifest should have no warnings, got %+v", r.Warnings())
	}
}

func TestLintZeroMatchFilesWarning(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{
  "name": "zm",
  "version": "1.0.0",
  "files": ["*.42m", "*.42x"],
  "dependencies": { "fgl": {} }
}`,
		"Main.42m": "MAIN\nEND MAIN\n",
	})
	r := loadLintReport(t)
	if r.HasErrors() {
		t.Fatalf("expected no errors (a .42m is present), got %+v", r.Errors())
	}
	if !contains(warningFields(r), "files") {
		t.Errorf("expected a zero-match files warning for *.42x, got %+v", r.Warnings())
	}
}

// TestLintEmptyPackageWarning: a package whose archive would hold nothing but
// fglpkg.json and docs is a WARNING, not an error — it stays publishable via
// `fglpkg publish --allow-empty`, so `fglpkg lint` flags it loudly but exits 0
// (GIS-276). This replaces the old BDL-only "no modules" hard error.
func TestLintEmptyPackageWarning(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{
  "name": "empty",
  "version": "1.0.0",
  "files": ["*.42m"],
  "dependencies": { "fgl": {} }
}`,
		"README.md": "# empty\n",
	})
	r := loadLintReport(t)
	if r.HasErrors() {
		t.Fatalf("an asset-less package is a warning, not an error, got errors: %+v", r.Errors())
	}
	var msg string
	for _, d := range r.Warnings() {
		msg += d.Message
	}
	if !strings.Contains(msg, "no assets") {
		t.Errorf("warning should mention no assets, got: %s", msg)
	}
}

// TestLintFlagsDroppedBDLSource pins the GIS-276-review fix: the kind-agnostic
// empty guard cannot see a dropped-modules mistake once any OTHER asset exists,
// so lint must still error when BDL source is present in the tree but none of it
// was staged. The check is keyed on BDL intent in the tree (not package kind),
// so a legitimately BDL-free bin/include package and a pure-webcomponent package
// with a stray example source both stay quiet.
func TestLintFlagsDroppedBDLSource(t *testing.T) {
	const meta = `"description":"d","license":"MIT","repository":"https://github.com/x/y","author":"a"`

	t.Run("bin asset masks dropped BDL source -> error", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			// No root/files: the default *.42m glob matches nothing, so src/Main.4gl
			// (uncompiled source) never stages, yet deploy.sh keeps it non-empty.
			"fglpkg.json":  `{"name":"c.demo","version":"1.0.0",` + meta + `,"bin":{"deploy":"deploy.sh"}}`,
			"src/Main.4gl": "MAIN\nEND MAIN\n",
			"deploy.sh":    "#!/bin/sh\necho hi\n",
		})
		r := loadLintReport(t)
		if !r.HasErrors() {
			t.Fatalf("BDL source present but none staged must error, got %+v", r.Diagnostics)
		}
		var msg string
		for _, d := range r.Errors() {
			msg += d.Message
		}
		if !strings.Contains(msg, "BDL source") {
			t.Errorf("error should name the dropped BDL source, got: %s", msg)
		}
	})

	t.Run("legit bin-only package with no BDL source stays quiet", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			"fglpkg.json": `{"name":"b.demo","version":"1.0.0",` + meta + `,"bin":{"deploy":"deploy.sh"}}`,
			"deploy.sh":   "#!/bin/sh\necho hi\n",
		})
		r := loadLintReport(t)
		if r.HasErrors() {
			t.Errorf("a bin-only package with no BDL source must not error, got %+v", r.Errors())
		}
	})

	t.Run("pure-webcomponent package with a stray example .4gl stays quiet", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			"fglpkg.json":                    `{"name":"w.demo","version":"1.0.0",` + meta + `,"webcomponents":["Chart"]}`,
			"webcomponents/Chart/Chart.html": "<html></html>\n",
			"examples/demo.4gl":              "MAIN\nEND MAIN\n",
		})
		r := loadLintReport(t)
		if r.HasErrors() {
			t.Errorf("a pure-webcomponent package must stay exempt, got %+v", r.Errors())
		}
	})

	t.Run("staged BDL module -> no error", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			"fglpkg.json": `{"name":"ok.demo","version":"1.0.0",` + meta + `,"files":["*.42m"]}`,
			"Main.42m":    "MAIN\nEND MAIN\n",
		})
		r := loadLintReport(t)
		if r.HasErrors() {
			t.Errorf("a package that stages a .42m must not error, got %+v", r.Errors())
		}
	})

	t.Run("ignored BDL source does not count as dropped", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			"fglpkg.json":   `{"name":"i.demo","version":"1.0.0",` + meta + `,"bin":{"deploy":"deploy.sh"}}`,
			"deploy.sh":     "#!/bin/sh\necho hi\n",
			".fglpkgignore": "src/\n",
			"src/Main.4gl":  "MAIN\nEND MAIN\n",
		})
		r := loadLintReport(t)
		if r.HasErrors() {
			t.Errorf("BDL source excluded by .fglpkgignore must not count as dropped, got %+v", r.Errors())
		}
	})
}

func TestLintUnresolvedProgramWarning(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{
  "name": "prog",
  "version": "1.0.0",
  "programs": ["Main", "Missing"],
  "dependencies": { "fgl": {} }
}`,
		"Main.42m": "MAIN\nEND MAIN\n",
	})
	r := loadLintReport(t)
	if r.HasErrors() {
		t.Fatalf("expected no errors, got %+v", r.Errors())
	}
	if !contains(warningFields(r), "programs") {
		t.Errorf("expected an unresolved-program warning for Missing, got %+v", r.Warnings())
	}
}

func TestLintNonexistentRootWarning(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{
  "name": "badroot",
  "version": "1.0.0",
  "root": "nope",
  "dependencies": { "fgl": {} }
}`,
	})
	r := loadLintReport(t)
	if !contains(warningFields(r), "root") {
		t.Errorf("expected a nonexistent-root warning, got %+v", r.Warnings())
	}
	// A missing root that breaks the BDL staging walk must ALSO surface as a
	// blocking error, so `lint` fails and pack/publish refuse — rather than the
	// old behaviour where lint warned, exited 0, and pack then died on its own
	// build. See lintProject: the root check no longer short-circuits the build.
	if !r.HasErrors() {
		t.Errorf("a missing root must be a blocking error, not just a warning; got %+v", r.Diagnostics)
	}
}

// TestLintFriendlyTypeErrorSurfaced verifies the GIS-269 friendly error (a
// scalar where an array is expected) reaches the user through `fglpkg lint`
// with a non-zero exit, not a raw json message.
func TestLintFriendlyTypeErrorSurfaced(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{
  "name": "typeerr",
  "version": "1.0.0",
  "docs": "README.md"
}`,
	})
	out, err := captureStdout(t, func() error { return cmdLint(nil) })
	if err == nil {
		t.Fatal("cmdLint should return a non-nil error for an invalid manifest")
	}
	var exitErr *ExitError
	if !errors.As(err, &exitErr) || exitErr.Code != 1 {
		t.Errorf("expected ExitError{Code:1}, got %v", err)
	}
	if !strings.Contains(out, "docs") || strings.Contains(out, "cannot unmarshal") {
		t.Errorf("expected a friendly field-named docs error, got:\n%s", out)
	}
}

// TestPackFlagsEmptyPackage confirms `pack --list` no longer REFUSES an
// asset-less package (that is publish's job, via --allow-empty) but flags it
// inline with the listing so the user sees the problem while inspecting the zip
// (GIS-276).
func TestPackFlagsEmptyPackage(t *testing.T) {
	t.Setenv("FGLPKG_GENERO_VERSION", "6.00.01")
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{
  "name": "empty",
  "version": "1.0.0",
  "files": ["*.42m"],
  "dependencies": { "fgl": {} }
}`,
		"README.md": "# empty\n",
	})
	out, err := captureStdout(t, func() error { return cmdPack([]string{"--list"}) })
	if err != nil {
		t.Fatalf("pack --list should succeed and flag (not refuse) an empty package, got: %v", err)
	}
	if !strings.Contains(out, "no assets") {
		t.Errorf("pack --list should flag the empty package on stdout, got:\n%s", out)
	}
}

func TestLintRejectsArguments(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{"name":"x","version":"1.0.0"}`,
	})
	if err := cmdLint([]string{"extra"}); err == nil {
		t.Error("cmdLint should reject positional arguments")
	}
}

// TestLintProgramResolutionSpellings pins the program check against every
// spelling a `programs` entry can take. The contract is that lint warns when
// `fglpkg bdl` could not launch the entry: cmdBdl compares the typed name to
// the declaration verbatim, then opens pkgDir + root + name + ".42m".
//
// So a path-qualified entry is matched EXACTLY, root-relative — lint used to
// index staged modules by basename alone, which both warned about correct
// path-qualified entries and (once GIS-657's first fix widened it) went silent
// on paths bdl cannot resolve. A bare entry keeps the basename match it has
// always had, because a bare name also excludes a module from the merged
// library root through materialize.programSets, wherever that module sits.
//
// Each row states what `fglpkg bdl` does with the same manifest, verified
// against a laid-out install while fixing GIS-657.
func TestLintProgramResolutionSpellings(t *testing.T) {
	cases := []struct {
		name     string
		manifest string
		files    map[string]string
		wantWarn bool
		// wantMsg, when set, must appear in the programs warning. Only the rows
		// whose MESSAGE carries information assert on it; the rest care solely
		// about the verdict.
		wantMsg string
	}{
		{
			// bdl: runs.
			name: "path-qualified under default root",
			manifest: `{
  "name": "pq", "version": "1.0.0", "dependencies": { "fgl": {} },
  "programs": ["examples/Demo"]
}`,
			files:    map[string]string{"examples/Demo.42m": "MAIN\nEND MAIN\n"},
			wantWarn: false,
		},
		{
			// bdl: runs. The bare form that actually resolves — the module sits
			// directly under root, so root + "Demo" + ".42m" is the staged file.
			name: "bare name of a module staged at root",
			manifest: `{
  "name": "bn", "version": "1.0.0", "dependencies": { "fgl": {} },
  "programs": ["Demo"]
}`,
			files:    map[string]string{"Demo.42m": "MAIN\nEND MAIN\n"},
			wantWarn: false,
		},
		{
			// bdl: FAILS — "module file not found: <pkg>/Demo.42m". Accepted all
			// the same, and deliberately: matched by basename, this entry still
			// keeps examples/Demo.42m out of the merged library root
			// (materialize.programSets), so it is doing a real job. lint has
			// always been silent here; GIS-657 neither widened nor closed it.
			// Closing it would newly warn on published manifests: GIS-659.
			name: "KNOWN GAP: bare name, module in a subdirectory, stays silent",
			manifest: `{
  "name": "gap", "version": "1.0.0", "dependencies": { "fgl": {} },
  "programs": ["Demo"]
}`,
			files:    map[string]string{"examples/Demo.42m": "MAIN\nEND MAIN\n"},
			wantWarn: false,
		},
		{
			// bdl: FAILS — "module file not found: <pkg>/wrong/Demo.42m". A path
			// means exactly one file, so the basename existing elsewhere must not
			// rescue it. This row is what makes the root handling load-bearing:
			// it fails if the path index is dropped or made archive-relative.
			name: "path-qualified to the WRONG directory still warns",
			manifest: `{
  "name": "wd", "version": "1.0.0", "dependencies": { "fgl": {} },
  "programs": ["wrong/Demo"]
}`,
			files:    map[string]string{"examples/Demo.42m": "MAIN\nEND MAIN\n"},
			wantWarn: true,
		},
		{
			// bdl: FAILS — the declaration is resolved UNDER root, so this looks
			// in src/src/demo/Prog.42m. Kills the "rootPrefix = \"\"" mutant.
			name: "archive-relative spelling under a non-default root still warns",
			manifest: `{
  "name": "ar", "version": "1.0.0", "dependencies": { "fgl": {} },
  "root": "src", "programs": ["src/demo/Prog"]
}`,
			files:    map[string]string{"src/demo/Prog.42m": "MAIN\nEND MAIN\n"},
			wantWarn: true,
		},
		{
			// bdl: runs. root is written "./src"; it must normalise to the same
			// prefix the archive uses ("src/"), or the strip misses and this warns.
			name: "non-default root written with a leading ./",
			manifest: `{
  "name": "dr", "version": "1.0.0", "dependencies": { "fgl": {} },
  "root": "./src", "programs": ["demo/Prog"]
}`,
			files:    map[string]string{"src/demo/Prog.42m": "MAIN\nEND MAIN\n"},
			wantWarn: false,
		},
		{
			// root is kept as a prefix in the archive ("src/demo/Prog.42m") while
			// the declaration is resolved underneath it, as cmdBdl resolves it:
			// pkgDir + root + program + ".42m".
			name: "path-qualified relative to a non-default root",
			manifest: `{
  "name": "rt", "version": "1.0.0", "dependencies": { "fgl": {} },
  "root": "src", "programs": ["demo/Prog"]
}`,
			files:    map[string]string{"src/demo/Prog.42m": "MAIN\nEND MAIN\n"},
			wantWarn: false,
		},
		{
			// bdl: FAILS both ways — typed verbatim it opens
			// examples/Demo.42m.42m, and typed without the suffix it is "not
			// declared in programs". The reference says names are given WITHOUT
			// the extension, so this entry can never launch and must warn.
			name: "trailing .42m on the declaration warns",
			manifest: `{
  "name": "ext", "version": "1.0.0", "dependencies": { "fgl": {} },
  "programs": ["examples/Demo.42m"]
}`,
			files:    map[string]string{"examples/Demo.42m": "MAIN\nEND MAIN\n"},
			wantWarn: true,
			// Without this the doubled extension in the text reads like a lint
			// bug, so the explanation is part of the behaviour, not decoration.
			wantMsg: "declare it without the .42m extension",
		},
		{
			// The check must still catch what it exists to catch.
			name: "genuinely unstaged program still warns",
			manifest: `{
  "name": "miss", "version": "1.0.0", "dependencies": { "fgl": {} },
  "programs": ["examples/Absent"]
}`,
			files:    map[string]string{"examples/Demo.42m": "MAIN\nEND MAIN\n"},
			wantWarn: true,
		},
		{
			// Nothing in internal/manifest validates `programs` entries, so this
			// check is the only thing that reports an empty one. It warned before
			// GIS-657 and still does.
			name: "empty entry warns",
			manifest: `{
  "name": "mt", "version": "1.0.0", "dependencies": { "fgl": {} },
  "programs": ["   "]
}`,
			files:    map[string]string{"Demo.42m": "MAIN\nEND MAIN\n"},
			wantWarn: true,
		},
		{
			// bdl: FAILS — it matches the typed name against the declaration
			// verbatim, so the padding is part of the name and the module it then
			// opens is "<root>/ Demo .42m". lint compares as written for the same
			// reason, so a padded entry is not quietly accepted.
			name: "entry padded with whitespace warns",
			manifest: `{
  "name": "ws", "version": "1.0.0", "dependencies": { "fgl": {} },
  "programs": [" Demo "]
}`,
			files:    map[string]string{"Demo.42m": "MAIN\nEND MAIN\n"},
			wantWarn: true,
		},
		{
			// importRoot rebases the archive and PublishCopy rewrites the SHIPPED
			// root to Rel(importRoot, root) — here "bin" — and that shipped root
			// is what the installed manifest carries and cmdBdl joins. Verified
			// by building this very manifest: the module stages at
			// "bin/demo/Prog.42m" and the shipped root is "bin".
			//
			// bdl demo/Prog: opens <pkg>/bin/demo/Prog.42m — runs. Stripping the
			// AUTHOR's root ("build/bin/") never matches the archive path, so
			// this warned until the prefix was taken from the shipped root.
			name: "root deeper than importRoot, declared relative to the shipped root",
			manifest: `{
  "name": "ir1", "version": "1.0.0", "dependencies": { "fgl": {} },
  "root": "build/bin", "importRoot": "build", "programs": ["demo/Prog"]
}`,
			files:    map[string]string{"build/bin/demo/Prog.42m": "MAIN\nEND MAIN\n"},
			wantWarn: false,
		},
		{
			// Same archive. bdl bin/demo/Prog: opens <pkg>/bin/bin/demo/Prog.42m
			// — fails. The archive-relative spelling of the row above, and the
			// importRoot twin of "archive-relative spelling under a non-default
			// root". Silent while the prefix came from the author's root.
			name: "root deeper than importRoot, archive-relative spelling still warns",
			manifest: `{
  "name": "ir2", "version": "1.0.0", "dependencies": { "fgl": {} },
  "root": "build/bin", "importRoot": "build", "programs": ["bin/demo/Prog"]
}`,
			files:    map[string]string{"build/bin/demo/Prog.42m": "MAIN\nEND MAIN\n"},
			wantWarn: true,
		},
		{
			// Control: root == importRoot collapses the shipped root to ".", so
			// the archive is "demo/Prog.42m" and bdl demo/Prog runs. This passed
			// even with the author-root prefix, but only by accident — "build/"
			// simply never matched the stripped path. Pinned so a future change
			// to the prefix logic cannot quietly rely on that accident.
			name: "root equal to importRoot",
			manifest: `{
  "name": "ir3", "version": "1.0.0", "dependencies": { "fgl": {} },
  "root": "build", "importRoot": "build", "programs": ["demo/Prog"]
}`,
			files:    map[string]string{"build/demo/Prog.42m": "MAIN\nEND MAIN\n"},
			wantWarn: false,
		},
		{
			// Control: importRoot INSIDE root (the `fglpkg init` default shape,
			// root "." and importRoot "lib"). Both the author's and the shipped
			// root are ".", so there is no prefix either way. bdl demo/Prog runs.
			name: "importRoot inside root",
			manifest: `{
  "name": "ir4", "version": "1.0.0", "dependencies": { "fgl": {} },
  "importRoot": "lib", "programs": ["demo/Prog"]
}`,
			files:    map[string]string{"lib/demo/Prog.42m": "MAIN\nEND MAIN\n"},
			wantWarn: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			files := map[string]string{"fglpkg.json": tc.manifest}
			for k, v := range tc.files {
				files[k] = v
			}
			writeLintProject(t, files)
			r := loadLintReport(t)
			if r.HasErrors() {
				t.Fatalf("unexpected errors: %+v", r.Errors())
			}
			got := contains(warningFields(r), "programs")
			if got != tc.wantWarn {
				t.Errorf("programs warning = %v, want %v (warnings: %+v)", got, tc.wantWarn, r.Warnings())
			}
			if tc.wantMsg != "" {
				found := false
				for _, d := range r.Warnings() {
					if d.Field == "programs" && strings.Contains(d.Message, tc.wantMsg) {
						found = true
						break
					}
				}
				if !found {
					t.Errorf("programs warning should mention %q (warnings: %+v)", tc.wantMsg, r.Warnings())
				}
			}
		})
	}
}

// loadConsumerReport loads the fixture manifest and runs the consumer pass.
func loadConsumerReport(t *testing.T) *manifest.Report {
	t.Helper()
	m, err := manifest.Load(".")
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	return lintConsumerManifest(m)
}

// errorFields collects the Field of every error diagnostic.
func errorFields(r *manifest.Report) []string {
	var out []string
	for _, d := range r.Errors() {
		out = append(out, d.Field)
	}
	return out
}

// TestLintPackPublishAgreeOnFormats pins the GIS-631 contract: a malformed
// value is an error in ALL THREE of lint, pack and publish, never in only some
// of them.
//
// The bug was a duplicated check. `publish` validated the version format,
// GIS-374 gave `pack` its own copy, and `lint` — the command whose entire job
// is to predict what the other two will say — had neither, so it called a
// manifest good that `pack` then refused. This test asserts the three verdicts
// together rather than lint's alone, because a test of lint alone is exactly
// what would have passed while the bug was live.
func TestLintPackPublishAgreeOnFormats(t *testing.T) {
	cases := []struct {
		name      string
		manifest  string
		wantField string // "" = no format problem expected
		wantMsg   string
	}{
		{
			name: "version is not semver",
			manifest: `{
  "name": "vers", "version": "1.2", "dependencies": { "fgl": {} }
}`,
			wantField: "version",
			wantMsg:   `version "1.2" is not valid semver`,
		},
		{
			name: "dependency constraint does not parse",
			manifest: `{
  "name": "dep", "version": "1.0.0",
  "dependencies": { "fgl": { "my-utils": "not-a-semver" } }
}`,
			wantField: "dependencies",
			// The message must name the dependency: "invalid constraint" alone
			// does not say WHICH of them to go and fix.
			wantMsg: `dependency "my-utils"`,
		},
		{
			// devDependencies are resolved by the same resolver, so a broken
			// constraint there is just as unresolvable — and the field name in
			// the message has to be the key the author wrote, not "dependencies".
			name: "devDependencies constraint does not parse",
			manifest: `{
  "name": "devdep", "version": "1.0.0", "dependencies": { "fgl": {} },
  "devDependencies": { "fgl": { "fglunit": "wat" } }
}`,
			wantField: "devDependencies",
			wantMsg:   `dependency "fglunit"`,
		},
		{
			name: "optionalDependencies constraint does not parse",
			manifest: `{
  "name": "optdep", "version": "1.0.0", "dependencies": { "fgl": {} },
  "optionalDependencies": { "fgl": { "extra": "nope" } }
}`,
			wantField: "optionalDependencies",
			wantMsg:   `dependency "extra"`,
		},
		{
			name: "a well-formed manifest has no format problem",
			manifest: `{
  "name": "good", "version": "1.0.0",
  "dependencies": { "fgl": { "my-utils": "^1.2.3" } }
}`,
			wantField: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			writeLintProject(t, map[string]string{
				"fglpkg.json":       tc.manifest,
				"examples/Demo.42m": "stub",
			})
			m, err := manifest.Load(".")
			if err != nil {
				t.Fatalf("Load: %v", err)
			}

			// 1. The shared definition.
			problems := m.FormatProblems()
			if tc.wantField == "" {
				if len(problems) != 0 {
					t.Fatalf("FormatProblems() = %+v, want none", problems)
				}
			} else {
				if len(problems) != 1 {
					t.Fatalf("FormatProblems() = %+v, want exactly 1", problems)
				}
				if problems[0].Field != tc.wantField {
					t.Errorf("problem field = %q, want %q", problems[0].Field, tc.wantField)
				}
				if !strings.Contains(problems[0].Message, tc.wantMsg) {
					t.Errorf("problem message %q should contain %q", problems[0].Message, tc.wantMsg)
				}
			}

			// 2. lint reports it as an ERROR (not a warning: pack exits non-zero).
			r := lintManifest(m, ".")
			gotLint := contains(errorFields(r), tc.wantField)
			if tc.wantField != "" && !gotLint {
				t.Errorf("lint errors = %+v, want one on field %q", r.Errors(), tc.wantField)
			}
			if tc.wantField == "" && r.HasErrors() {
				t.Errorf("lint reported errors on a good manifest: %+v", r.Errors())
			}

			// 3. publish refuses it, with the same sentence.
			err = m.ValidateForPublish()
			if tc.wantField == "" {
				// A good-but-incomplete manifest still fails publish for its
				// missing metadata; it must not fail for a FORMAT problem.
				if err != nil && strings.Contains(err.Error(), "not valid semver") {
					t.Errorf("ValidateForPublish reported a format problem on a good manifest: %v", err)
				}
			} else {
				if err == nil {
					t.Fatalf("ValidateForPublish() = nil, want an error")
				}
				if !strings.Contains(err.Error(), tc.wantMsg) {
					t.Errorf("ValidateForPublish error %q should contain %q", err.Error(), tc.wantMsg)
				}
			}
		})
	}
}

// TestLintAcceptsEveryConstraintInstallAccepts is the guard on the other side
// of GIS-631: validating constraints must not start refusing manifests that
// resolve today. The check delegates to semver.ParseConstraint, the function
// the resolver itself calls, so this pins that delegation rather than a
// second, drifting opinion about what a constraint may look like.
//
// "" and null are absent on purpose: UnmarshalJSON rejects them before any of
// this runs, so match-any has to be spelled "*" or "latest".
func TestLintAcceptsEveryConstraintInstallAccepts(t *testing.T) {
	for _, c := range []string{
		"^1.2.3", "~1.2", ">=1.0 <2.0", "1.2.3", "*", "latest",
		">=1.0.0 || <0.5.0", "1.x", ">1.0.0-beta.1", "  ^2.0.0  ",
	} {
		t.Run(c, func(t *testing.T) {
			writeLintProject(t, map[string]string{
				"fglpkg.json": `{
  "name": "c", "version": "1.0.0",
  "dependencies": { "fgl": { "dep": "` + c + `" } }
}`,
				"examples/Demo.42m": "stub",
			})
			m, err := manifest.Load(".")
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if p := m.FormatProblems(); len(p) != 0 {
				t.Errorf("constraint %q was rejected: %+v", c, p)
			}
		})
	}
}

// TestLintConsumerMode pins the third half of GIS-631: a project (consumer)
// manifest could not be checked at all, because `lint` judged every fglpkg.json
// as a package to publish.
func TestLintConsumerMode(t *testing.T) {
	// What `fglpkg init --yes` writes, in a directory that holds BDL sources.
	initManifest := `{
  "name": "myproject", "version": "0.1.0", "license": "UNLICENSED",
  "dependencies": {}
}`

	t.Run("package mode errors on an init manifest beside BDL source", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			"fglpkg.json": initManifest,
			"app.4gl":     "MAIN\nEND MAIN\n",
		})
		r := loadLintReport(t)
		if !r.HasErrors() {
			t.Fatal("package mode should still report the dropped-BDL error; " +
				"consumer mode is an opt-in, not a relaxation of the default")
		}
	})

	t.Run("consumer mode accepts it", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			"fglpkg.json": initManifest,
			"app.4gl":     "MAIN\nEND MAIN\n",
		})
		r := loadConsumerReport(t)
		if r.HasErrors() {
			t.Errorf("consumer mode should exit clean: %+v", r.Errors())
		}
		// Publish metadata is nobody's business for a manifest that is never
		// published — these warnings are the noise that made the check useless.
		for _, f := range []string{"description", "repository", "author", "license"} {
			if contains(warningFields(r), f) {
				t.Errorf("consumer mode should not warn about publish metadata %q (warnings: %+v)", f, r.Warnings())
			}
		}
	})

	t.Run("consumer mode still rejects a bad constraint", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			"fglpkg.json": `{
  "name": "myproject", "version": "0.1.0",
  "dependencies": { "fgl": { "my-utils": "not-a-semver" } }
}`,
			"app.4gl": "MAIN\nEND MAIN\n",
		})
		r := loadConsumerReport(t)
		if !contains(errorFields(r), "dependencies") {
			t.Errorf("consumer mode must report an unresolvable constraint: %+v", r.Errors())
		}
	})

	t.Run("consumer mode still rejects a bad version", func(t *testing.T) {
		writeLintProject(t, map[string]string{
			"fglpkg.json": `{ "name": "myproject", "version": "0.1", "dependencies": {} }`,
			"app.4gl":     "MAIN\nEND MAIN\n",
		})
		r := loadConsumerReport(t)
		if !contains(errorFields(r), "version") {
			t.Errorf("consumer mode must report a malformed version: %+v", r.Errors())
		}
	})
}

// TestLintRejectsUnknownFlag keeps --consumer from swallowing typos.
func TestLintRejectsUnknownFlag(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json":       `{ "name": "x", "version": "1.0.0", "dependencies": {} }`,
		"examples/Demo.42m": "stub",
	})
	if err := cmdLint([]string{"--consumerr"}); err == nil {
		t.Error("cmdLint should reject an unknown flag")
	}
	if err := cmdLint([]string{"--consumer"}); err != nil {
		t.Errorf("cmdLint --consumer should succeed on a valid manifest: %v", err)
	}
}

// TestLintConsumerModeStillChecksRouting pins what consumer mode KEEPS. The
// user guide lists registry routing as checked, but every other consumer test
// asserts something the mode drops, so removing the m.lintRouting(r) call
// turned a project with an undeclared defaultRegistry into "looks good" and the
// whole suite stayed green (PR #114 review, mutant B7).
func TestLintConsumerModeStillChecksRouting(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{
  "name": "p", "version": "0.1.0",
  "defaultRegistry": "no-such-registry",
  "dependencies": { "fgl": {} }
}`,
	})
	r := loadConsumerReport(t)
	if len(r.Warnings())+len(r.Errors()) == 0 {
		t.Error("consumer mode reported nothing for a defaultRegistry no registries entry declares")
	}
}

// TestLintConsumerModeChecksEveryDependencyBlock pins that the mode reads all
// three scopes, not just prod: a project's devDependencies are the ones it
// most often hand-edits.
func TestLintConsumerModeChecksEveryDependencyBlock(t *testing.T) {
	for _, field := range []string{"dependencies", "devDependencies", "optionalDependencies"} {
		t.Run(field, func(t *testing.T) {
			writeLintProject(t, map[string]string{
				"fglpkg.json": `{
  "name": "p", "version": "0.1.0",
  "` + field + `": { "fgl": { "my-utils": "not-a-constraint" } }
}`,
			})
			r := loadConsumerReport(t)
			if !contains(errorFields(r), field) {
				t.Errorf("consumer mode did not report %s: %+v", field, r.Errors())
			}
		})
	}
}

// TestLintDoesNotDoubleTheMissingVersion pins that an ABSENT version is
// reported once, by Validate, and not a second time as a malformed value.
func TestLintDoesNotDoubleTheMissingVersion(t *testing.T) {
	writeLintProject(t, map[string]string{
		"fglpkg.json": `{ "name": "p", "dependencies": { "fgl": {} } }`,
	})
	r := loadConsumerReport(t)
	if n := len(r.Errors()); n != 1 {
		t.Errorf("a missing version produced %d errors, want 1: %+v", n, r.Errors())
	}
}

// TestLintConsumerFlagRoutesToConsumerMode pins the routing inside cmdLint
// itself, not just the two report builders. Every other consumer test calls
// lintConsumerManifest directly, so replacing the whole branch with the package
// pass left the suite green (mutant M4). The fixture is one package mode
// ERRORS on — BDL source under root that no "files" pattern staged — so the two
// modes cannot both pass it.
func TestLintConsumerFlagRoutesToConsumerMode(t *testing.T) {
	files := map[string]string{
		"fglpkg.json": `{ "name": "p", "version": "0.1.0", "dependencies": { "fgl": {} } }`,
		"app.4gl":     "MAIN\nEND MAIN\n",
	}

	writeLintProject(t, files)
	if err := cmdLint([]string{"--consumer"}); err != nil {
		t.Errorf("--consumer must not run the package checks: %v", err)
	}

	writeLintProject(t, files)
	if err := cmdLint(nil); err == nil {
		t.Error("plain lint must still report the dropped BDL source")
	}
}
