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
