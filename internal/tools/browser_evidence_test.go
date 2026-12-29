package tools

import (
	"context"
	"gemini-mcp-hub/internal/mcp"
	"strings"
	"testing"
)

func TestWebChecksAreForCurrentEdits(t *testing.T) {
	b, _ := reliabilityHub(t)
	ctx := mcp.WithSessionID(context.Background(), "web-evidence")
	call := b.server.CallToolInternal
	report := func(status string) *mcp.ToolResult {
		return call(ctx, "update_progress", map[string]any{"title": "web", "steps": []any{map[string]any{"title": "test", "status": status}}, "deliverable": "app.html"})
	}
	write := func() {
		if call(ctx, "write_file", map[string]any{"path": "app.html", "content": "<b>2</b>"}).IsError {
			t.Fatal("write failed")
		}
	}
	write()
	b.ClearWorkflowProgress()
	report("in_progress")
	verify := func() *mcp.ToolResult {
		return browserEvidence(mcp.TextResult("ok"), []map[string]any{
			{"action": "screenshot", "ok": true}, {"action": "eval_js", "ok": true}, {"action": "assert_text", "ok": true}, {"action": "dom_audit", "ok": true},
		})
	}
	observe := func() func(*mcp.ToolResult) {
		return b.ObserveToolExecution(ctx, "browser_control", map[string]any{"action": "steps"})
	}
	check := func(v int) {
		t.Helper()
		st := b.WorkflowSnapshot()["progress"].(ProgressState)
		if st.BrowserAssertions != v || st.BrowserAudits != v {
			t.Fatal(st)
		}
	}
	observe()(verify())
	check(1)
	delayed := observe()
	write()
	check(0)
	delayed(verify())
	check(0)
	observe()(verify())
	check(1)
	observe()(mcp.ErrorResult("failed"))
	check(0)
	if res := report("done"); !strings.Contains(res.Content[0].Text, "assert_text") {
		t.Fatal(res)
	}
	report("in_progress")
	observe()(verify())
	if res := report("done"); strings.Contains(res.Content[0].Text, "assert_text") || !strings.Contains(res.Content[0].Text, "网页文本断言通过 1 项") {
		t.Fatal(res)
	}
}
