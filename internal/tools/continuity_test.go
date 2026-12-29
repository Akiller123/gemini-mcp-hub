package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/mcp"
)

func TestProjectResumeAcrossRestart(t *testing.T) {
	b, dir := reliabilityHub(t)
	ctx := mcp.WithSessionID(context.Background(), "resume-a")
	r := b.server.CallToolInternal(ctx, "update_progress", map[string]any{
		"title": "Build prototype", "next_step": "Test the add button",
		"steps": []any{map[string]any{"title": "Implementation", "status": "done"}, map[string]any{"title": "Test", "status": "in_progress"}},
	})
	if r.IsError {
		t.Fatal(r)
	}
	finish := b.ObserveToolExecution(ctx, "run_shell", map[string]any{"command": "DO_NOT_KEEP"})
	finish(mcp.JSONResult(map[string]any{"job_id": "job-example", "status": "running", "stdout": "PRIVATE_OUTPUT"}))
	notes := b.projectNotes(dir)["recent"].([]taskNote)
	if len(notes) != 1 || len(notes[0].Jobs) != 1 || notes[0].Jobs[0] != "job-example" || notes[0].LastResult != "submitted" || notes[0].NextCall["tool"] != "job_status" {
		t.Fatal(notes)
	}
	data, err := os.ReadFile(b.notesPath(workspaceKey(dir)))
	if err != nil || strings.Contains(string(data), "DO_NOT_KEEP") || strings.Contains(string(data), "PRIVATE_OUTPUT") {
		t.Fatal("bad resume storage", err)
	}
	other := filepath.Join(dir, "other")
	if err := os.Mkdir(other, 0700); err != nil {
		t.Fatal(err)
	}
	if n := b.projectNotes(other)["recent"].([]taskNote); len(n) != 0 {
		t.Fatal(n)
	}
	b2 := NewBundle(b.cfgMgr, b.log, b.guard)
	defer b2.Shutdown()
	res, err := b2.handleProjectBootstrap(context.Background(), map[string]any{"resume_only": true})
	if err != nil {
		t.Fatal(err)
	}
	var saved struct{ Resume struct{ Recent []taskNote } }
	if err := json.Unmarshal([]byte(res.Content[0].Text), &saved); err != nil {
		t.Fatal(err)
	}
	records := saved.Resume.Recent
	if len(records) != 1 || records[0].Next != "Test the add button" || len(records[0].Steps) != 2 || !records[0].JobsExpired || len(records[0].Jobs) > 0 || records[0].NextCall != nil {
		t.Fatalf("unsafe restart: %+v", records)
	}
	b.ClearWorkflowProgress()
	if len(b.projectNotes(dir)["recent"].([]taskNote)) != 0 {
		t.Fatal("dismissed note survived")
	}
}

func TestToolRecoveryHintAndWorkspaceIsolation(t *testing.T) {
	b, dir := reliabilityHub(t)
	for _, name := range []string{"one", "two"} {
		p := filepath.Join(dir, name, "app")
		if err := os.MkdirAll(p, 0755); err != nil {
			t.Fatal(err)
		}
		if err := b.cfgMgr.Update(func(cfg *config.Config) { cfg.DefaultWorkspaceDir = p }); err != nil {
			t.Fatal(err)
		}
		r := b.server.CallToolInternal(context.Background(), "update_progress", map[string]any{"title": "same", "next_step": name})
		if r.IsError {
			t.Fatal(r)
		}
		r = b.server.CallToolInternal(context.Background(), "write_file", map[string]any{"path": filepath.Join(dir, "wrong.txt"), "content": "x"})
		if !r.IsError || !strings.Contains(r.Content[0].Text, "project_bootstrap") {
			t.Fatalf("missing recovery hint: %+v", r)
		}
	}
	for _, name := range []string{"one", "two"} {
		r := b.projectNotes(filepath.Join(dir, name, "app"))["recent"].([]taskNote)
		if len(r) != 1 || r[0].Next != name {
			t.Fatal(r)
		}
	}
}

func TestBrowserCheckResults(t *testing.T) {
	ctx := context.Background()
	calls := 0
	read := func(js string) (any, error) {
		calls++
		text := "old"
		if calls > 1 {
			text = "Hello\n  world"
		}
		return map[string]any{"state": "visible", "text": text}, nil
	}
	step := map[string]any{"selector": "#message", "expected": "Hello world", "wait_ms": 500}
	res, _, err := assertBrowserText(ctx, read, step)
	if err != nil || res["ok"] != true || calls != 2 {
		t.Fatal(res, err, calls)
	}
	step["expected"] = "wrong"
	step["wait_ms"] = 0
	res, _, err = assertBrowserText(ctx, read, step)
	if err != nil || res["ok"] != false || res["actual"] != "Hello world" {
		t.Fatal(res, err)
	}
	if !batchFailure("tab", []map[string]any{res}, "retry").IsError {
		t.Fatal("lost batch error")
	}
	for _, strict := range []bool{false, true} {
		audit := map[string]any{"ok": true, "dom_audit": map[string]any{"ok": false}}
		flagAudit(audit, strict)
		if audit["ok"] == strict || audit["review_needed"] != true {
			t.Fatal(audit)
		}
	}
}

func TestInvalidProcessCommandExplainsArgsBeforeCreatingLog(t *testing.T) {
	b, dir := reliabilityHub(t)
	res := b.server.CallToolInternal(context.Background(), "manage_process", map[string]any{"action": "start", "command": "python.exe -m http.server 18995 --bind 127.0.0.1", "log_file": "test.log"})
	if !res.IsError || !strings.Contains(res.Content[0].Text, "system_inspect") {
		t.Fatal(res)
	}
	if _, err := os.Stat(filepath.Join(dir, "test.log")); !os.IsNotExist(err) {
		t.Fatal("created a log for an invalid command")
	}
}

func TestLargeBootstrapKeepsResumeReadable(t *testing.T) {
	b, dir := reliabilityHub(t)
	ctx := mcp.WithSessionID(context.Background(), "large")
	if err := b.cfgMgr.Update(func(c *config.Config) { c.MaxOutputChars = 2400 }); err != nil {
		t.Fatal(err)
	}
	b.server.CallToolInternal(ctx, "update_progress", map[string]any{"title": "test", "next_step": "inspect result"})
	for _, f := range []string{"go.mod", "README.md", "package.json"} {
		if err := os.WriteFile(filepath.Join(dir, f), []byte(strings.Repeat("a", 1600)), 0644); err != nil {
			t.Fatal(err)
		}
	}
	r := b.server.CallToolInternal(ctx, "project_bootstrap", nil)
	text := r.Content[0].Text
	if !json.Valid([]byte(text)) || !strings.Contains(text, "inspect result") || !strings.Contains(text, "omitted") {
		t.Fatal(text)
	}
}
