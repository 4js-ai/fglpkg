package manifest_test

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/4js-mikefolcher/fglpkg/internal/manifest"
)

// The checks here pin FormatProblems itself — the single definition `lint`,
// `pack` and `publish` all read (GIS-631). They were added from the PR #114
// review, which mutation-tested the original set and found these five
// behaviours unpinned: the sort, the scope order, the version TrimSpace, the
// blank object-form constraint, and the field prefix in pack/publish.

// Map iteration order is random, so a report built straight from the map would
// differ run to run and a CI diff of lint output would be noise. Six names in
// one scope make an unsorted walk fail essentially every run.
func TestFormatProblemsOrderIsStable(t *testing.T) {
	m := manifest.New("p", "1.0.0", "", "")
	m.Dependencies.FGL = map[string]string{"f": "bad", "e": "bad", "d": "bad", "c": "bad", "b": "bad", "a": "bad"}
	m.DevDependencies.FGL = map[string]string{"z": "bad", "y": "bad"}
	m.OptionalDependencies.FGL = map[string]string{"q": "bad"}

	var got []string
	for _, p := range m.FormatProblems() {
		// Message is `dependency "<name>": …`, so the first quoted run is the name.
		got = append(got, p.Field+"/"+strings.Split(p.Message, `"`)[1])
	}
	want := []string{
		"dependencies/a", "dependencies/b", "dependencies/c",
		"dependencies/d", "dependencies/e", "dependencies/f",
		"devDependencies/y", "devDependencies/z",
		"optionalDependencies/q",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("order is not stable\n got  %v\n want %v", got, want)
	}
}

// Repeating the walk must give byte-identical output: the sort is what makes
// `lint` output diffable between runs, and one run cannot prove it.
func TestFormatProblemsOrderRepeats(t *testing.T) {
	m := manifest.New("p", "1.0.0", "", "")
	m.Dependencies.FGL = map[string]string{"f": "bad", "e": "bad", "d": "bad", "c": "bad", "b": "bad", "a": "bad"}

	first := problemLines(m)
	for i := 0; i < 20; i++ {
		if got := problemLines(m); !reflect.DeepEqual(got, first) {
			t.Fatalf("run %d differs\n got  %v\n want %v", i, got, first)
		}
	}
}

func problemLines(m *manifest.Manifest) []string {
	var out []string
	for _, p := range m.FormatProblems() {
		out = append(out, p.String())
	}
	return out
}

// A padded version is judged on its value, which is what the private `pack`
// check did before this became shared — dropping the TrimSpace would silently
// start refusing a manifest pack accepts today.
func TestFormatProblemsTrimsVersion(t *testing.T) {
	for _, v := range []string{"1.2.3", "  1.2.3  ", "\t1.2.3\n"} {
		m := manifest.New("p", v, "", "")
		if got := m.FormatProblems(); len(got) != 0 {
			t.Errorf("version %q reported %d problem(s): %v", v, len(got), got)
		}
	}
	// Still a format problem when trimming leaves something unparseable.
	for _, v := range []string{"  1.2  ", "   "} {
		m := manifest.New("p", v, "", "")
		if got := m.FormatProblems(); len(got) != 1 {
			t.Errorf("version %q reported %d problem(s), want 1: %v", v, len(got), got)
		}
	}
}

// An ABSENT version is Validate's to report ("missing required field"), not a
// malformed value. Reporting both made `lint` print two errors for one cause.
func TestFormatProblemsIgnoresAbsentVersion(t *testing.T) {
	m := manifest.New("p", "", "", "")
	if got := m.FormatProblems(); len(got) != 0 {
		t.Errorf("an absent version produced %d format problem(s), want 0: %v", len(got), got)
	}
	if err := m.Validate(); err == nil || !strings.Contains(err.Error(), "version") {
		t.Errorf("Validate must still report the missing version, got %v", err)
	}
}

// `pack` and `publish` print the problem through String(); without the field
// prefix one line stands for all three dependency blocks and the author cannot
// tell which one holds the typo.
func TestValidateForPublishNamesTheDependencyBlock(t *testing.T) {
	for _, tc := range []struct {
		name  string
		apply func(m *manifest.Manifest)
		want  string
	}{
		{"prod", func(m *manifest.Manifest) { m.Dependencies.FGL = map[string]string{"zeta": "wat"} }, "dependencies:"},
		{"dev", func(m *manifest.Manifest) { m.DevDependencies.FGL = map[string]string{"fglunit": "wat"} }, "devDependencies:"},
		{"optional", func(m *manifest.Manifest) { m.OptionalDependencies.FGL = map[string]string{"q": "wat"} }, "optionalDependencies:"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := manifest.New("multi", "1.0.0", "d", "a")
			m.License, m.Repository, m.Author = "MIT", "https://github.com/example/d", "a"
			tc.apply(m)
			err := m.ValidateForPublish()
			if err == nil {
				t.Fatal("ValidateForPublish accepted an unparseable constraint")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Errorf("publish error does not name the block %q: %v", tc.want, err)
			}
		})
	}
}

// The version line carries no field prefix doubling: "version" leads the
// message already, so FieldMessage must leave it alone.
func TestFormatProblemStringDoesNotDoubleTheField(t *testing.T) {
	m := manifest.New("p", "1.2", "", "")
	got := m.FormatProblems()
	if len(got) != 1 {
		t.Fatalf("want 1 problem, got %d: %v", len(got), got)
	}
	if strings.HasPrefix(got[0].String(), "version: version") {
		t.Errorf("field doubled: %s", got[0].String())
	}
	if !strings.HasPrefix(got[0].String(), `version "1.2"`) {
		t.Errorf("unexpected line: %s", got[0].String())
	}
}

// A blank constraint parses as "match any" and silently resolves to the latest
// version, so every spelling of blank must be refused at load. The object form
// tested == "" only, which let "   " through (PR #114 review).
func TestLoadRejectsBlankConstraintInEveryForm(t *testing.T) {
	for _, dep := range []string{
		`""`, `null`, `"   "`, `"\t"`,
		`{"version": ""}`, `{"version": null}`, `{"version": "   "}`, `{"version": "\t"}`,
	} {
		dir := t.TempDir()
		body := `{"name":"p","version":"1.0.0","dependencies":{"fgl":{"my-utils":` + dep + `}}}`
		if err := os.WriteFile(filepath.Join(dir, manifest.Filename), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := manifest.Load(dir); err == nil {
			t.Errorf("Load accepted a blank constraint %s", dep)
		}
	}
	// The control: a real constraint in the object form still loads, registry
	// pin and all.
	dir := t.TempDir()
	body := `{"name":"p","version":"1.0.0","dependencies":{"fgl":{"my-utils":{"version":"^1.0.0","registry":"acme"}}}}`
	if err := os.WriteFile(filepath.Join(dir, manifest.Filename), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	m, err := manifest.Load(dir)
	if err != nil {
		t.Fatalf("Load rejected a valid object-form constraint: %v", err)
	}
	if m.Dependencies.FGL["my-utils"] != "^1.0.0" || m.Dependencies.FGLPins["my-utils"] != "acme" {
		t.Errorf("object form lost its values: %v / %v", m.Dependencies.FGL, m.Dependencies.FGLPins)
	}
}
