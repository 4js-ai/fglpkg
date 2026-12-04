package manifest

import (
	"fmt"
	"sort"
	"strings"

	"github.com/4js-mikefolcher/fglpkg/internal/config"
)

// Severity classifies a lint Diagnostic. Errors block (fglpkg lint exits
// non-zero, and pack/publish refuse); warnings are advisory and printed but
// never block on their own.
type Severity int

const (
	// SeverityError marks a problem that must be fixed before the package is
	// fit to build or publish.
	SeverityError Severity = iota
	// SeverityWarning marks a likely-but-not-certain mistake (a footgun) that
	// is surfaced loudly but does not, by itself, stop pack/publish.
	SeverityWarning
)

// Diagnostic is a single lint finding. Field names the offending manifest key
// (e.g. "files", "programs") in user-facing terms, or is empty for a
// whole-manifest finding.
type Diagnostic struct {
	Severity Severity
	Field    string
	Message  string
}

// Report accumulates lint Diagnostics from the manifest layer and the CLI
// (filesystem) layer, so `lint`, `pack`, and `publish` share one structured
// result instead of each re-deriving errors as plain strings.
type Report struct {
	Diagnostics []Diagnostic
}

// Add appends a diagnostic with the given severity.
func (r *Report) Add(sev Severity, field, msg string) {
	r.Diagnostics = append(r.Diagnostics, Diagnostic{Severity: sev, Field: field, Message: msg})
}

// Errorf appends a SeverityError diagnostic, formatting the message.
func (r *Report) Errorf(field, format string, a ...any) {
	r.Add(SeverityError, field, fmt.Sprintf(format, a...))
}

// Warnf appends a SeverityWarning diagnostic, formatting the message.
func (r *Report) Warnf(field, format string, a ...any) {
	r.Add(SeverityWarning, field, fmt.Sprintf(format, a...))
}

// HasErrors reports whether any diagnostic is a SeverityError.
func (r *Report) HasErrors() bool {
	for _, d := range r.Diagnostics {
		if d.Severity == SeverityError {
			return true
		}
	}
	return false
}

// Errors returns the SeverityError diagnostics, in insertion order.
func (r *Report) Errors() []Diagnostic { return r.bySeverity(SeverityError) }

// Warnings returns the SeverityWarning diagnostics, in insertion order.
func (r *Report) Warnings() []Diagnostic { return r.bySeverity(SeverityWarning) }

func (r *Report) bySeverity(sev Severity) []Diagnostic {
	var out []Diagnostic
	for _, d := range r.Diagnostics {
		if d.Severity == sev {
			out = append(out, d)
		}
	}
	return out
}

// LintInto appends the manifest-level diagnostics for m to r:
//
//   - Structural problems: surfaced from Validate() as a single error
//     diagnostic (Validate is fail-fast, so at most one is reported per run).
//   - Malformed values (FormatProblems): errors, because `pack` and `publish`
//     exit non-zero on them. Reporting them as warnings would recreate the bug
//     this shared definition exists to close (GIS-631).
//   - Missing publish-readiness fields (description, license, repository,
//     author): warnings, so `lint` stays useful mid-development while
//     `publish` continues to treat them as hard errors via ValidateForPublish.
//   - Duplicate keywords: a warning.
//
// Filesystem-derived diagnostics (zero-match globs, unresolved programs,
// missing modules, nonexistent root/importRoot) are added separately by the
// CLI layer, which owns the staging/walk primitives.
func (m *Manifest) LintInto(r *Report) { m.lintInto(r, false) }

// LintConsumerInto appends the diagnostics that apply to a PROJECT (consumer)
// manifest: the fglpkg.json of a directory that only installs packages, as the
// fglpkg.json reference calls it.
//
// It reports what such a file can actually get wrong — structure, the version
// format, dependency constraints, registry routing — and nothing that only
// makes sense for a package someone publishes. Without it there was no way to
// check a consumer manifest at all: `lint` judges every fglpkg.json as a
// package, so in a directory holding BDL sources it reported the "BDL source
// exists but none was staged" ERROR plus warnings for the missing description,
// repository and author, none of which a consumer owes anybody (GIS-631).
//
// Skipped here, and why each is a package-only question:
//   - publish metadata (description, license, repository, author): nobody
//     consumes a consumer manifest, so there is no one to tell.
//   - duplicate keywords: publish metadata too.
//   - duplicate profile entries: `profile` stages files INTO a package.
//
// The caller skips the staging build entirely, which is what removes the
// zero-match glob, program-resolution, dropped-BDL and empty-package findings.
func (m *Manifest) LintConsumerInto(r *Report) { m.lintInto(r, true) }

func (m *Manifest) lintInto(r *Report, consumer bool) {
	if err := m.Validate(); err != nil {
		r.Errorf("", "%s", err.Error())
	}

	// Malformed values, from the one definition `pack` and `publish` also use,
	// so `lint` can no longer pass a manifest they refuse (GIS-631). Errors, not
	// warnings: both of the others exit non-zero on these.
	for _, p := range m.FormatProblems() {
		r.Errorf(p.Field, "%s", p.Message)
	}

	if consumer {
		m.lintRouting(r)
		return
	}

	for _, f := range publishRequiredFields {
		if strings.TrimSpace(f.getter(m)) == "" {
			msg := f.name + " is not set"
			if f.hintMsg != "" {
				msg += " (" + f.hintMsg + ")"
			}
			msg += "; required before publishing"
			r.Warnf(f.name, "%s", msg)
		}
	}

	if dups := duplicateStrings(m.Keywords); len(dups) > 0 {
		r.Warnf("keywords", "duplicate keyword(s): %s", strings.Join(dups, ", "))
	}

	// A duplicated profile entry would stage the same file twice and put it on
	// FGLPROFILE twice — harmless (the later copy is identical, and FGLPROFILE
	// is last-wins) but always a mistake worth pointing out. Compared by
	// canonical path, since "profiles/app.4gp" and "./profiles/app.4gp" are one
	// file to pack; the message reports the canonical spelling.
	if dups := duplicatePaths(m.Profile); len(dups) > 0 {
		r.Warnf("profile", "duplicate profile file(s): %s", strings.Join(dups, ", "))
	}

	m.lintRouting(r)
}

// lintRouting maps config's routing findings into the report. Routing config
// (registries + the defaults/mirror that reference them) is validated as the
// checked-in project layer in isolation so it stays portable across machines
// (GIS-368). config owns the rule; we map its findings to the report's
// error/warning severities. It applies to a consumer manifest too — naming the
// registries a project installs from is exactly a consumer's business.
func (m *Manifest) lintRouting(r *Report) {
	for _, d := range config.LintProjectRouting(m.Registries, m.DefaultRegistry, m.DefaultConsumeRegistry, m.MavenMirror) {
		if d.Warning {
			r.Warnf(d.Field, "%s", d.Message)
		} else {
			r.Errorf(d.Field, "%s", d.Message)
		}
	}
}

// duplicateStrings returns the distinct values that appear more than once in
// values, sorted, for a stable message.
func duplicateStrings(values []string) []string {
	return duplicatesBy(values, func(v string) string { return v })
}

// duplicatePaths is duplicateStrings for relative paths: entries are compared
// (and reported) in their canonical cleaned, slash-separated form.
func duplicatePaths(values []string) []string {
	return duplicatesBy(values, cleanRelPath)
}

// duplicatesBy returns the distinct keys that more than one value maps to,
// sorted, for a stable message.
func duplicatesBy(values []string, key func(string) string) []string {
	seen := make(map[string]int, len(values))
	for _, v := range values {
		seen[key(v)]++
	}
	var dups []string
	for v, n := range seen {
		if n > 1 {
			dups = append(dups, v)
		}
	}
	sort.Strings(dups)
	return dups
}
