package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/logger"
	"gemini-mcp-hub/internal/mcp"
	"gemini-mcp-hub/internal/security"
)

func reliabilityHub(t *testing.T) (*Bundle, string) {
	t.Helper()
	dir := t.TempDir()
	cfg, err := config.Load(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := cfg.Update(func(c *config.Config) {
		c.DefaultWorkspaceDir = dir
		c.AllowedRoots = []string{dir}
		c.WorkspaceLock = true
	}); err != nil {
		t.Fatal(err)
	}
	log, err := logger.New(dir, "INFO", 5, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	guard := security.NewGuard(cfg)
	srv := mcp.NewServer(cfg, log, guard)
	b := NewBundle(cfg, log, guard)
	b.RegisterAll(srv)
	t.Cleanup(func() { b.Shutdown(); srv.Close(); log.Close() })
	return b, dir
}

func TestReportedProgressNeedsIndependentEvidence(t *testing.T) {
	b, _ := reliabilityHub(t)
	a := mcp.WithSessionID(context.Background(), "same-prefix-a")
	other := mcp.WithSessionID(context.Background(), "same-prefix-b")
	report := func(ctx context.Context, id, step string) *mcp.ToolResult {
		return b.server.CallToolInternal(ctx, "update_progress", map[string]any{
			"task_id": id, "title": "Same title", "focus": "Canvas",
			"steps": []any{map[string]any{"title": "Render and check", "status": step}},
		})
	}
	for _, step := range []string{"pending", "in_progress", "done"} {
		if report(a, "", step).IsError {
			t.Fatal(step)
		}
	}
	st := b.WorkflowSnapshot()["progress"].(ProgressState)
	if st.Status != "reported" || st.ToolCalls != 0 || st.CheckPassed || st.Evidence == "" {
		t.Fatalf("unsubstantiated claim: %+v", st)
	}
	if !report(other, st.ID, "done").IsError {
		t.Fatal("cross-session update accepted")
	}
	report(a, st.ID, "in_progress")
	report(other, "", "in_progress")
	b.server.CallToolInternal(a, "write_file", map[string]any{"path": "real.txt", "content": "test"})
	for _, item := range b.WorkflowSnapshot()["tasks"].([]ProgressState) {
		if item.CheckPassed || (item.FileWrites == 1) != (item.ID == st.ID) {
			t.Fatalf("misattribution: %+v", item)
		}
	}
	b.server.CallToolInternal(other, "update_progress", map[string]any{"clear": true})
	if tasks := b.WorkflowSnapshot()["tasks"].([]ProgressState); len(tasks) != 1 || tasks[0].ID != st.ID {
		t.Fatalf("cross session clear: %+v", tasks)
	}
}

func TestIdleNotDoneAndConcurrentSameLabel(t *testing.T) {
	b, _ := reliabilityHub(t)
	ctx := mcp.WithSessionID(context.Background(), "01234567-1")
	finish1 := b.ObserveToolExecution(ctx, "run_shell", nil)
	finish2 := b.ObserveToolExecution(ctx, "run_shell", nil)
	finish2(mcp.ErrorResult("failed"))
	finish1(mcp.TextResult("ok"))
	b.ObserveToolExecution(mcp.WithSessionID(context.Background(), "01234567-2"), "read_file", nil)(mcp.TextResult("ok"))
	b.wfUI.mu.Lock()
	for _, task := range b.wfUI.tasks {
		task.lastToolDoneTime = time.Now().Add(-time.Minute)
	}
	b.wfUI.mu.Unlock()
	tasks := b.WorkflowSnapshot()["tasks"].([]ProgressState)
	if len(tasks) != 2 {
		t.Fatalf("collision: %+v", tasks)
	}
	for _, item := range tasks {
		if len(item.Steps) == 2 {
			if item.Status != "failed" || item.Steps[0].Status != "done" || item.Steps[1].Status != "failed" {
				t.Fatalf("lost error: %+v", item)
			}
		} else if item.Status != "idle" {
			t.Fatalf("silent success: %+v", item)
		}
	}
}

func TestWorkspacePinnedThroughHTTP(t *testing.T) {
	b, dir := reliabilityHub(t)
	handler := b.server.Handler()
	rpc := func(method, sid string, params any) *httptest.ResponseRecorder {
		data, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
		req := httptest.NewRequest(http.MethodPost, b.cfgMgr.Get().SecretPath, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		if sid != "" {
			req.Header.Set("Mcp-Session-Id", sid)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}
	init := func() string {
		w := rpc("initialize", "", map[string]any{})
		sid := w.Header().Get("Mcp-Session-Id")
		if sid == "" {
			t.Fatal(w.Body.String())
		}
		return sid
	}
	switchTo := func(folder string, locked bool) string {
		p := filepath.Join(dir, folder)
		if err := os.MkdirAll(p, 0755); err != nil {
			t.Fatal(err)
		}
		if err := b.cfgMgr.Update(func(c *config.Config) { c.DefaultWorkspaceDir = p; c.WorkspaceLock = locked }); err != nil {
			t.Fatal(err)
		}
		return p
	}
	a := switchTo("A", true)
	old := init()
	other := switchTo("B", true)
	current := init()
	call := func(id, content string) *httptest.ResponseRecorder {
		return rpc("tools/call", id, map[string]any{"name": "write_file", "arguments": map[string]any{"path": "test.txt", "content": content}})
	}
	if w := call(old, "wrong"); !strings.Contains(w.Body.String(), "workspace changed") {
		t.Fatal(w.Body.String())
	}
	if _, err := os.Stat(filepath.Join(other, "test.txt")); !os.IsNotExist(err) {
		t.Fatal("wrong folder received file")
	}
	if w := call("expired", "wrong"); w.Code != 404 {
		t.Fatalf("expected reinit: %d", w.Code)
	}
	call(current, "B")
	switchTo("B", false)
	call(old, "A")
	for want, path := range map[string]string{"A": a, "B": other} {
		if data, err := os.ReadFile(filepath.Join(path, "test.txt")); err != nil || string(data) != want {
			t.Fatalf("%s %q %v", path, data, err)
		}
	}
}

func TestWebDeliveryRepair(t *testing.T) {
	b, dir := reliabilityHub(t)
	ctx := mcp.WithSessionID(context.Background(), "web")
	const path = "index.html"
	send := func(file string) *mcp.ToolResult {
		return b.server.CallToolInternal(ctx, "update_progress", map[string]any{
			"task_id": "demo", "title": "Web UI", "deliverable": file,
			"steps": []any{map[string]any{"title": "Build", "status": "done"}},
		})
	}
	for _, invalid := range []string{"missing.html", ".", "../outside.html"} {
		if got := send(invalid); !got.IsError || !strings.Contains(got.Content[0].Text, "retry") {
			t.Fatalf("bad delivery accepted: %+v", got)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, path), nil, 0644); err != nil {
		t.Fatal(err)
	}
	if !send(path).IsError {
		t.Fatal("accepted empty file")
	}
	if card := b.WorkflowSnapshot()["progress"].(ProgressState); card.Status != "failed" || card.DeliveryError == "" {
		t.Fatal(card)
	}
	if err := os.WriteFile(filepath.Join(dir, path), []byte("<h1>Demo</h1>"), 0644); err != nil {
		t.Fatal(err)
	}
	if got := send(path); got.IsError {
		t.Fatal(got)
	}
	cards := b.WorkflowSnapshot()["tasks"].([]ProgressState)
	if len(cards) != 1 || cards[0].Status != "reported" || !strings.Contains(cards[0].Delivery, path) || cards[0].CheckPassed || cards[0].DeliveryError != "" {
		t.Fatal(cards)
	}
}

func TestProgressDisplayTracksActiveAndPending(t *testing.T) {
	b, _ := reliabilityHub(t)
	ctx := mcp.WithSessionID(context.Background(), "progress-display")
	card := func() ProgressState { return b.WorkflowSnapshot()["progress"].(ProgressState) }
	plan := func(st string) {
		r := b.server.CallToolInternal(ctx, "update_progress", map[string]any{"title": "Display", "next_step": "check output", "steps": []any{map[string]any{"title": "Validate", "status": st}}})
		if r.IsError {
			t.Fatal(r)
		}
	}
	plan("in_progress")
	finish1 := b.ObserveToolExecution(ctx, "run_script", map[string]any{"runtime": "python", "code": "private code"})
	finish2 := b.ObserveToolExecution(ctx, "read_file", nil)
	if s := card(); s.ActiveCount != 2 || s.ActiveAction != "读取与分析代码" || s.NextStep != "check output" {
		t.Fatal(s)
	}
	finish2(mcp.TextResult("ok"))
	if s := card(); s.ActiveCount != 1 || s.ActiveAction != "运行 Python 脚本" || s.LastOutcome != "done" {
		t.Fatal(s)
	}
	finish1(mcp.JSONResult(map[string]any{"job_id": "p1", "status": "running"}))
	plan("done")
	b.ClearWorkflowProgressTask("", true)
	if s := card(); s.ActiveCount != 0 || s.PendingJobs != 1 || s.LastOutcome != "submitted" || s.LastAction != "运行 Python 脚本" || b.WorkflowSnapshot()["runningCount"] != 1 {
		t.Fatal(s)
	}
	b.ObserveToolExecution(ctx, "job_status", map[string]any{"job_id": "p1"})(mcp.ErrorResult("failed"))
	if s := card(); s.LastOutcome != "failed" || s.PendingJobs != 0 || s.LastAction != "查询后台任务" {
		t.Fatal(s)
	}
	b.ClearWorkflowProgressTask("", true)
	if b.WorkflowSnapshot()["progress"] != nil {
		t.Fatal("resolved task retained")
	}
	b.ObserveToolExecution(ctx, "run_shell", nil)(mcp.JSONResult(map[string]any{"job_id": "p2", "status": "running"}))
	b.wfUI.mu.Lock()
	for _, item := range b.wfUI.tasks {
		item.updatedTime = time.Now().Add(-2 * time.Minute)
		item.lastToolDoneTime = item.updatedTime
	}
	b.wfUI.mu.Unlock()
	if s := card(); s.Status == "idle" || s.SinceUpdateMs < 60000 || s.PendingJobs != 1 {
		t.Fatal(s)
	}
}

func TestTurboReconnectDisplay(t *testing.T) {
	for _, tc := range []string{"fork", "fresh", "unrelated", "pending", "inflight", "changed", "invalid"} {
		t.Run(tc, func(t *testing.T) {
			b, dir := reliabilityHub(t)
			ctxA := mcp.WithSessionID(context.Background(), "A")
			ctxB := mcp.WithSessionID(context.Background(), "B")
			const marker = "gh-1234567890abcdef"
			report := func(ctx context.Context, id, tag string, n int) *mcp.ToolResult {
				var steps []any
				for i, title := range []string{"plan", "style", "logic", "test", "deliver"} {
					st := "pending"
					if i < n {
						st = "done"
					} else if i <= 2 {
						st = "in_progress"
					}
					if n == 5 && i == 1 && tc == "changed" {
						title = "different"
					}
					steps = append(steps, map[string]any{"title": title, "status": st})
				}
				return b.server.CallToolInternal(ctx, "update_progress", map[string]any{"title": "Daily todo", "project": "local-todo-app", "chat_id": tag, "task_id": id, "steps": steps})
			}
			tag := marker
			if tc == "invalid" {
				tag = "guess"
			}
			if report(ctxA, "", tag, 1).IsError {
				t.Fatal("setup")
			}
			old := b.WorkflowSnapshot()["progress"].(ProgressState)
			finish := b.ObserveToolExecution(ctxA, "write_file", map[string]any{"path": "demo"})
			switch tc {
			case "pending":
				finish(mcp.JSONResult(map[string]any{"status": "running", "job_id": "j1"}))
			case "inflight":
				defer finish(mcp.TextResult("ok"))
			default:
				finish(mcp.TextResult("ok"))
			}
			if tc == "unrelated" {
				tag = "gh-0123456789abcdef"
			}
			id := ""
			if tc == "fork" {
				id = old.ID
			}
			result := report(ctxB, id, tag, 5)
			if result.IsError {
				t.Fatal(result)
			}
			snap := b.WorkflowSnapshot()
			rows := snap["tasks"].([]ProgressState)
			if tc != "fork" && tc != "fresh" {
				if len(rows) != 2 || snap["runningCount"] != 1 {
					t.Fatalf("other card lost %v", rows)
				}
				return
			}
			if len(rows) != 1 || rows[0].ID == old.ID || rows[0].Status != "reported" || rows[0].FileWrites != 0 || !rows[0].Continued || snap["runningCount"] != 0 {
				t.Fatalf("stale card or copied evidence %+v", rows)
			}
			if tc == "fork" && !strings.Contains(result.Content[0].Text, "New MCP session") {
				t.Fatal(result)
			}
			notes := b.projectNotes(dir)["recent"].([]taskNote)
			if len(notes) != 1 || notes[0].ID != rows[0].ID {
				t.Fatal(notes)
			}
			b.server.CallToolInternal(ctxA, "update_progress", map[string]any{"clear": true})
			if b.WorkflowSnapshot()["progress"].(ProgressState).ID != rows[0].ID {
				t.Fatal("ownership transferred")
			}
		})
	}
}
