package tools

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"gemini-mcp-hub/internal/mcp"
)

func TestResumeAfterUnverifiedBrowserClaim(t *testing.T) {
	b, dir := reliabilityHub(t)
	ctx := mcp.WithSessionID(context.Background(), "work")
	call := b.server.CallToolInternal
	var id string
	report := func(status string, blocked bool) map[string]any {
		t.Helper()
		r := call(ctx, "update_progress", map[string]any{"task_id": id, "title": "Demo", "steps": []any{
			map[string]any{"title": "Write project files", "status": "done"},
			map[string]any{"title": "浏览器视觉自检与效果验证", "status": status},
		}})
		var m map[string]any
		if r.IsError != blocked || json.Unmarshal([]byte(r.Content[0].Text), &m) != nil {
			t.Fatal(r)
		}
		if id != "" && m["task_id"] != id {
			t.Fatal("lost task identity")
		}
		id = m["task_id"].(string)
		return m
	}
	report("in_progress", false)
	for _, path := range []string{"one/index.html", "one/style.css", "one/ui.js", "one/data.js"} {
		if call(ctx, "write_file", map[string]any{"path": path, "content": "example"}).IsError {
			t.Fatal(path)
		}
	}
	if step := report("in_progress", false); step["next_call"].(map[string]any)["tool"] != "preview_media" {
		t.Fatal(step)
	}
	blocked := report("done", true)
	if blocked["verification_pending"] != true || blocked["done"] != float64(1) || blocked["next_call"].(map[string]any)["arguments"].(map[string]any)["path"] != "one/index.html" {
		t.Fatal(blocked)
	}
	notes := b.projectNotes(dir)["recent"].([]taskNote)
	if len(notes) != 1 || notes[0].Report != "running" || !strings.Contains(notes[0].Next, "复测") || notes[0].Steps[1].Status != "in_progress" {
		t.Fatal(notes)
	}
	if got := report("skipped", false); got["status"] != "reported" {
		t.Fatal(got)
	}
}

func TestBrowserCheckIdentityAndFreshness(t *testing.T) {
	const step = "Verify browser screenshots"
	for _, tc := range []struct {
		name, entry   string
		loaded        int64
		shot, blocked bool
	}{
		{"wrong file", "another/index.html", 20, true, true},
		{"stale page", "demo/index.html", 9, true, true},
		{"no screenshot", "demo/index.html", 20, false, true},
		{"verified", "demo/index.html", 20, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := &ProgressState{Status: "reported", Steps: []ProgressStep{{Title: step, Status: "done"}}}
			entry := &progressEntry{state: st, lastEditMS: 10}
			entry.recordPages([]webProof{{filepath.Clean(tc.entry), false, tc.loaded}, {filepath.Clean(tc.entry), tc.shot, tc.loaded}})
			if entry.checkWebClaim("index.html", filepath.Clean("demo/index.html")) != tc.blocked {
				t.Fatal(st)
			}
		})
	}
	for _, title := range []string{"完成配色", "Implement visual theme", "Run unit tests", "API integration test"} {
		if check, _ := browserClaim(title); check {
			t.Fatal(title)
		}
	}
}
