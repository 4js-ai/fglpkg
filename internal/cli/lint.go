package cli

import (
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/4js-mikefolcher/fglpkg/internal/manifest"
)

// cmdLint validates fglpkg.json and the package it would produce, printing an
// errors + warnings report. It exits non-zero when any error is found, so it
// can gate CI. The same checks run automatically inside `pack` and `publish`
// (see enforceLint) so the footguns cannot be skipped.
//
//	fglpkg lint             (alias: fglpkg check)
//	fglpkg lint --consumer  check a project manifest, not a package
func cmdLint(args []string) error {
	consumer := false
	for _, a := range args {
		if a == "--consumer" {
			consumer = true
			continue
		}
		return fmt.Errorf("unexpected argument %q (fglpkg lint takes no arguments, or --consumer)", a)
	}

	m, err := manifest.Load(".")
	if err != nil {
		if os.IsNotExist(err) {
			return fmt.Errorf("no %s in current directory — run 'fglpkg init' first", manifest.Filename)
		}
		// A load failure is the friendly, field-named error from manifest.Load
		// (GIS-269). Report it as the single blocking error — semantic checks
		// cannot run on a manifest that does not decode.
		var r manifest.Report
		r.Errorf("", "%s", err.Error())
		printLintReport(os.Stdout, &r)
		return &ExitError{Code: 1, Err: lintSummaryErr(&r)}
	}

	// In consumer mode the package is never staged, so the whole build is
	// skipped rather than built and discarded.
	report := lintConsumerManifest(m)
	if !consumer {
		report = lintManifest(m, ".")
	}
	printLintReport(os.Stdout, report)
	if report.HasErrors() {
		return &ExitError{Code: 1, Err: lintSummaryErr(report)}
	}
	return nil
}

// builtPackage is the result of staging + zipping the package once. lint builds
// it to inspect the authoritative staged layout; pack/publish then reuse the
// same bytes rather than repeating the (identical, deterministic) staging walk.
type builtPackage struct {
	zip      []byte
	checksum string
	entries  []zipEntry
	// empty is the GIS-276 verdict: the staged archive holds no asset — nothing
	// but fglpkg.json and files matched solely by `docs`. pack flags it, publish
	// refuses it unless --allow-empty.
	empty bool
}

// lintManifest runs the full lint pass and returns the combined report. It is
// the report-only view used by `fglpkg lint` and the tests; pack/publish call
// lintProject directly so they can reuse the built package.
func lintManifest(m *manifest.Manifest, srcDir string) *manifest.Report {
	report, built, buildErr := lintProject(m, srcDir)
	if buildErr != nil {
		report.Errorf("", "package cannot be built: %s", buildErr.Error())
	}
	// An asset-less package is a warning, not an error: it is legitimately
	// publishable with `fglpkg publish --allow-empty`, so `lint` flags it loudly
	// but still exits 0 (GIS-276). pack/publish read built.empty directly.
	if built != nil && built.empty {
		report.Warnf("", "package would publish with no assets — only %s and files matched by \"docs\" were staged; check your \"files\" / \"webcomponents\" declarations",
			manifest.Filename)
	}
	return report
}

// lintConsumerManifest runs the consumer-manifest pass: the checks that apply
// to the fglpkg.json of a directory that only INSTALLS packages.
//
// It deliberately does not build the package. That is the whole point: the
// staging walk is what produces the zero-match glob, program-resolution,
// dropped-BDL and empty-package findings, every one of which asks "is this a
// good package?" of a file that was never meant to be one. `fglpkg init --yes`
// in a directory holding BDL sources wrote a manifest that `lint` then failed
// (GIS-631).
func lintConsumerManifest(m *manifest.Manifest) *manifest.Report {
	report := &manifest.Report{}
	m.LintConsumerInto(report)
	return report
}

// lintProject runs the full lint pass for a project rooted at srcDir. It merges
// the manifest-level diagnostics (m.LintInto) with the filesystem-derived ones,
// which need the staging/walk primitives that live in this package, and builds
// the package once.
//
// It returns three things kept deliberately separate:
//   - the diagnostics report (manifest + semantic findings),
//   - the built package (nil when the build failed), for callers to reuse,
//   - the raw build error (nil on success). Staging/build failures are returned
//     here, NOT folded into the report as a validation error, so callers can
//     report them as build errors instead of mislabeling them "manifest failed
//     validation".
func lintProject(m *manifest.Manifest, srcDir string) (*manifest.Report, *builtPackage, error) {
	report := &manifest.Report{}
	m.LintInto(report)

	root := m.Root
	if root == "" {
		root = "."
	}

	// root / importRoot existence are friendly hints. A missing root that
	// actually breaks staging is surfaced authoritatively by the build below
	// (as a build error that blocks pack/publish); we no longer bail out here,
	// which used to let `fglpkg lint` pass a project that pack/publish cannot
	// build. For a pure-webcomponent package the BDL walk is skipped, so a
	// missing root is only ever the advisory warning.
	if fi, err := os.Stat(filepath.Join(srcDir, root)); err != nil || !fi.IsDir() {
		report.Warnf("root", "root directory %q does not exist", root)
	}
	if m.ImportRoot != "" {
		if fi, err := os.Stat(filepath.Join(srcDir, m.ImportRoot)); err != nil || !fi.IsDir() {
			report.Warnf("importRoot", "importRoot directory %q does not exist", m.ImportRoot)
		}
	}

	// Zero-match globs. Only explicit patterns are checked — the default
	// *.42m/*.42f/*.sch set is not user-authored, so its not-matching is covered
	// by the empty-package guard and the dropped-BDL-source check below.
	lintZeroMatchFiles(m, srcDir, root, report)
	lintZeroMatchDocs(m, srcDir, report)

	// Build the package once to get the authoritative staged layout. A staging
	// error (importRoot escape, missing bin script, webcomponent entry point,
	// path collision, nonexistent root, …) is a real, blocking build failure —
	// returned as buildErr so the caller frames it honestly.
	zipData, checksum, empty, err := buildPackageZipClassified(m)
	if err != nil {
		return report, nil, err
	}
	entries, err := listZipEntries(zipData)
	if err != nil {
		return report, nil, err
	}
	built := &builtPackage{zip: zipData, checksum: checksum, entries: entries, empty: empty}

	// Collect the staged .42m modules for the program check, and note whether ANY
	// BDL source reached the archive for the completeness check.
	//
	// Modules are indexed by their ROOT-RELATIVE path, because that is what a
	// `programs` entry has to be for `fglpkg bdl` to launch it: cmdBdl compares
	// the typed name to the declaration verbatim, then opens
	// pkgDir + root + name + ".42m". Indexing by BASENAME is what made lint warn
	// about every path-qualified program even though pack had staged it at
	// exactly that path (GIS-657).
	//
	// Root-relative, not archive-relative: `root` is kept as a prefix inside the
	// archive (root "src" stages to "src/demo/Prog.42m") while the declaration is
	// resolved UNDERNEATH it, so the prefix is stripped here for the two to meet.
	// Indexing the archive path instead would accept "src/demo/Prog", which bdl
	// resolves to src/src/demo/Prog.42m and cannot open.
	//
	// A second index by basename serves BARE names only — see the loop below.
	// An entry that does not sit under root (a .42m rebased by `include`) keeps
	// its archive path, which can only widen what a bare name resolves to.
	moduleFull := make(map[string]bool)
	moduleBase := make(map[string]bool)
	// The prefix comes from the SHIPPED root, not the author's `root`, because
	// the shipped root is the one cmdBdl joins: `importRoot` rebases the archive
	// and PublishCopy rewrites root to Rel(importRoot, root). With
	// root "build/bin" + importRoot "build" the module stages at
	// "bin/demo/Prog.42m" and the installed manifest says root "bin", so
	// stripping the author's "build/bin/" would never match and every correct
	// declaration would warn. Without importRoot the two roots are the same
	// string, so this is a no-op for the ordinary package.
	rootPrefix := ""
	if clean := path.Clean(filepath.ToSlash(m.PublishCopy().Root)); clean != "." && clean != "/" {
		rootPrefix = strings.TrimPrefix(clean, "/") + "/"
	}
	stagedBDL := false
	for _, e := range entries {
		name := filepath.ToSlash(e.name)
		base := path.Base(name)
		if strings.HasSuffix(base, ".42m") {
			moduleFull[strings.TrimSuffix(strings.TrimPrefix(name, rootPrefix), ".42m")] = true
			moduleBase[strings.TrimSuffix(base, ".42m")] = true
		}
		if isBDLSourceFile(base) {
			stagedBDL = true
		}
	}

	// The empty-package check (a staged archive holding nothing but fglpkg.json
	// and docs) is kind-agnostic and lives on built.empty. lintManifest turns it
	// into a warning for `fglpkg lint`; pack flags it; publish refuses it unless
	// --allow-empty (GIS-276).
	//
	// The empty guard cannot see a dropped-modules mistake once any OTHER asset
	// exists (a bin script, an include file), so guard against that separately:
	// if the tree under root shows BDL intent — any staged-eligible .4gl/.per/
	// .42m/.42f/.sch source — but none of it reached the archive, the packaging
	// config (root/files) is silently dropping it. This restores the coverage the
	// old BDL-only error gave without its false positive: the tree scan keeps a
	// legitimately BDL-free bin/include package quiet (no BDL source present),
	// while still catching a BDL package that lost its modules. The gate matches
	// the old one so a pure-webcomponent package stays exempt.
	if (m.HasBDLContent() || !m.HasWebcomponents()) && !stagedBDL {
		if ignore, ierr := loadIgnore(srcDir); ierr == nil && treeHasBDLSource(root, ignore) {
			report.Errorf("root", "BDL source exists under %q but none of it was staged into the package — "+
				"check `root` and `files` (compiled modules such as *.42m must match); the package would ship no BDL", root)
		}
	}

	// Program resolution: each declared program must name a staged .42m the way
	// `fglpkg bdl` will look for it — root-relative, and WITHOUT the extension,
	// as docs/fglpkg-json-reference.md specifies. The two spellings are not
	// equally free, because they do not mean the same thing:
	//
	//   - A PATH-QUALIFIED entry means exactly one file. cmdBdl opens
	//     root + entry + ".42m" and nothing else, so it is matched exactly. A
	//     path naming a directory the module is not in ("wrong/Demo"), or one
	//     spelled relative to the archive rather than to root under a non-default
	//     root ("src/demo/Prog" when root is already "src", which resolves to
	//     src/src/demo/Prog.42m), cannot launch and is still reported.
	//   - A BARE entry is also how a module is EXCLUDED from the merged library
	//     root: materialize.programSets and env.programMatcher both match it by
	//     basename, wherever the module sits. So a bare name whose basename is
	//     staged somewhere is doing a real job even when bdl cannot launch it,
	//     and warning about it would be a false positive for that use. It is
	//     accepted on the basename alone, as it was before GIS-657.
	//
	// Consequence worth knowing: a bare name whose module is NOT directly under
	// root stays silent here while `fglpkg bdl` cannot run it. That gap predates
	// GIS-657 and is left as it was rather than widened or closed here; closing
	// it would newly warn on published manifests and needs a decision about what
	// `programs` means, so it is tracked separately as GIS-659.
	//
	// The entry is compared as written, with no trimming: cmdBdl matches the
	// typed name against it verbatim, so surrounding whitespace is part of the
	// name there too and an entry carrying it cannot launch either.
	for _, p := range m.Programs {
		mod := filepath.ToSlash(p)
		bare := !strings.Contains(mod, "/")
		if moduleFull[mod] || (bare && moduleBase[mod]) {
			continue
		}
		// An entry already carrying ".42m" can never resolve — cmdBdl appends a
		// second one — and the doubled extension in the message reads like a lint
		// bug unless the cause is named.
		hint := ""
		if strings.HasSuffix(mod, ".42m") {
			hint = " (declare it without the .42m extension)"
		}
		report.Warnf("programs", "declared program %q does not resolve to a staged %s.42m under %q%s",
			p, p, root, hint)
	}

	return report, built, nil
}

// lintZeroMatchFiles warns for each explicit `files` pattern that matches no
// file under root, reusing the exact matcher and skip rules the pack staging
// walk uses (filesPatternMatch + .fglpkgignore + the .fglpkg/ artifact-dir
// skip) so lint agrees with what `pack` produces.
func lintZeroMatchFiles(m *manifest.Manifest, srcDir, root string, report *manifest.Report) {
	if len(m.Files) == 0 {
		return
	}
	ignore, err := loadIgnore(srcDir)
	if err != nil {
		return // a broken .fglpkgignore surfaces elsewhere; skip zero-match here
	}
	hits := make(map[string]int, len(m.Files))
	for _, p := range m.Files {
		hits[p] = 0
	}
	_ = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if isPackArtifactDir(path) || dirShouldBeSkipped(ignore, path) {
				return filepath.SkipDir
			}
			return nil
		}
		base := filepath.Base(path)
		relToRoot, relToRootErr := filepath.Rel(root, path)
		relPath, relErr := filepath.Rel(".", path)
		if relErr != nil {
			relPath = path
		}
		if ignore.shouldExclude(relPath, false) {
			return nil
		}
		for _, p := range m.Files {
			if filesPatternMatch(p, base, relToRoot, relToRootErr) {
				hits[p]++
			}
		}
		return nil
	})
	for _, p := range m.Files {
		if hits[p] == 0 {
			report.Warnf("files", "pattern %q matched no files under root %q", p, root)
		}
	}
}

// lintZeroMatchDocs warns for each `docs` pattern that matches no file,
// mirroring stageDocFiles (matchGlob against the project-relative path).
func lintZeroMatchDocs(m *manifest.Manifest, srcDir string, report *manifest.Report) {
	if len(m.Docs) == 0 {
		return
	}
	ignore, err := loadIgnore(srcDir)
	if err != nil {
		return
	}
	hits := make(map[string]int, len(m.Docs))
	for _, p := range m.Docs {
		hits[p] = 0
	}
	_ = filepath.Walk(".", func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			if isPackArtifactDir(path) || dirShouldBeSkipped(ignore, path) {
				return filepath.SkipDir
			}
			return nil
		}
		relPath, relErr := filepath.Rel(".", path)
		if relErr != nil {
			relPath = path
		}
		if ignore.shouldExclude(relPath, false) {
			return nil
		}
		for _, p := range m.Docs {
			if matchGlob(p, relPath) {
				hits[p]++
			}
		}
		return nil
	})
	for _, p := range m.Docs {
		if hits[p] == 0 {
			report.Warnf("docs", "pattern %q matched no files", p)
		}
	}
}

// bdlSourceExtensions are the file kinds that count as "BDL content": compiled
// modules/forms/schemas and 4gl/per source. Used to answer "does this tree
// contain BDL source at all" for the dropped-modules completeness check.
var bdlSourceExtensions = []string{".42m", ".42f", ".42s", ".sch", ".4gl", ".per"}

func isBDLSourceFile(base string) bool {
	for _, ext := range bdlSourceExtensions {
		if strings.HasSuffix(base, ext) {
			return true
		}
	}
	return false
}

// treeHasBDLSource reports whether the source tree under root holds any BDL
// source file the packer would consider — respecting .fglpkgignore and the
// .fglpkg/ artifact-dir skip, exactly as stageBDLFiles/lintZeroMatchFiles walk.
// It answers "does this tree show BDL intent?" for the completeness check, so an
// ignored or artifact-dir .4gl never counts as dropped content.
func treeHasBDLSource(root string, ignore *ignoreSet) bool {
	found := false
	_ = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return nil // a genuine walk failure is surfaced authoritatively by the build
		}
		if info.IsDir() {
			if isPackArtifactDir(path) || dirShouldBeSkipped(ignore, path) {
				return filepath.SkipDir
			}
			return nil
		}
		relPath, relErr := filepath.Rel(".", path)
		if relErr != nil {
			relPath = path
		}
		if ignore.shouldExclude(relPath, false) {
			return nil
		}
		if isBDLSourceFile(filepath.Base(path)) {
			found = true
			return filepath.SkipAll
		}
		return nil
	})
	return found
}

// printLintReport writes the human-readable errors + warnings report, using the
// repo's inline glyph convention (✓ clean, ⚠ warning, ✗ error).
func printLintReport(w io.Writer, r *manifest.Report) {
	for _, d := range r.Errors() {
		fmt.Fprintf(w, "✗ %s\n", formatDiagnostic(d))
	}
	for _, d := range r.Warnings() {
		fmt.Fprintf(w, "⚠ %s\n", formatDiagnostic(d))
	}
	nErr, nWarn := len(r.Errors()), len(r.Warnings())
	if nErr == 0 && nWarn == 0 {
		fmt.Fprintln(w, "✓ fglpkg.json looks good")
		return
	}
	fmt.Fprintf(w, "\n%d error%s, %d warning%s\n",
		nErr, plural(nErr), nWarn, plural(nWarn))
}

// formatDiagnostic renders a single diagnostic as "field: message" (or just
// the message for whole-manifest findings).
func formatDiagnostic(d manifest.Diagnostic) string {
	if d.Field == "" {
		return d.Message
	}
	// Avoid a doubled "field: field: …" when the message already leads with it.
	if strings.HasPrefix(d.Message, d.Field+":") || strings.HasPrefix(d.Message, d.Field+" ") {
		return d.Message
	}
	return d.Field + ": " + d.Message
}

// lintSummaryErr builds the one-line error that drives the non-zero exit and is
// printed to stderr by main.
func lintSummaryErr(r *manifest.Report) error {
	n := len(r.Errors())
	return fmt.Errorf("fglpkg lint found %d error%s", n, plural(n))
}

// enforceLint runs the shared lint pass for pack/publish: it prints any
// warnings loudly to stderr and returns a blocking error when the manifest
// fails validation, so the package is never silently built/uploaded with a
// footgun. On success it returns the package built during the lint pass, so the
// caller reuses it instead of staging + zipping a second time.
//
// A staging/build failure is returned as a build error (not framed as a
// manifest-validation problem); only genuine manifest/semantic errors get the
// "manifest failed validation" framing.
func enforceLint(m *manifest.Manifest, srcDir string) (*builtPackage, error) {
	report, built, buildErr := lintProject(m, srcDir)
	for _, d := range report.Warnings() {
		fmt.Fprintf(os.Stderr, "warning: %s\n", formatDiagnostic(d))
	}
	if buildErr != nil {
		return nil, fmt.Errorf("cannot build package zip: %w", buildErr)
	}
	if report.HasErrors() {
		var b strings.Builder
		b.WriteString("manifest failed validation:")
		for _, d := range report.Errors() {
			b.WriteString("\n  - " + formatDiagnostic(d))
		}
		return nil, fmt.Errorf("%s", b.String())
	}
	return built, nil
}

// plural returns "s" when n != 1, for simple message pluralization.
func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}
