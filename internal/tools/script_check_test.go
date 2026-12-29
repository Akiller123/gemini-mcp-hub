package tools

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/mcp"
)

func TestCheckComparison(t *testing.T) {
	for _, bad := range []string{"", "1 2", "{", "null log", "[1,]", "{\"a\":1,\"a\":1}", strings.Repeat("[", 65) + "0" + strings.Repeat("]", 65), strings.Repeat(" ", 65537) + "0"} {
		if _, err := decodeCheck([]byte(bad)); err == nil {
			t.Fatal("accepted invalid check")
		}
	}
	for _, pair := range []struct {
		a, b  string
		equal bool
	}{
		{"{\"b\":2,\"a\":[null]}", "{\"a\": [null], \"b\": 2}", true},
		{"9007199254740993", "9007199254740992", false}, {"1", "1.0", false},
		{"null", "[]", false}, {"false", "0", false}, {"[1]", "[1,2]", false},
		{"{}", "{\"a\":null}", false}, {"{\"k\":null}", "{}", false},
	} {
		a, e1 := decodeCheck([]byte(pair.a))
		b, e2 := decodeCheck([]byte(pair.b))
		if e1 != nil || e2 != nil || (firstDifference("$", a, b) == nil) != pair.equal {
			t.Fatal(pair, e1, e2)
		}
	}
}

func TestScriptRegression(t *testing.T) {
	if _, err := exec.LookPath("python"); err != nil {
		t.Skip("Python missing")
	}
	b, dir := reliabilityHub(t)
	ctx := mcp.WithSessionID(context.Background(), "script")
	call := b.server.CallToolInternal
	report := func(status string) *mcp.ToolResult {
		return call(ctx, "update_progress", map[string]any{"title": "check outputs", "steps": []any{map[string]any{"title": "regression", "status": status}}})
	}
	report("in_progress")
	const code = "import json, time\ndef keep(xs): return list(set(xs))\nprint(json.dumps([keep([3,1,3,2]),keep([])]))"
	args := map[string]any{"runtime": "python", "code": code, "expected_json": "[[3,1,2],[]]"}
	bad := call(ctx, "run_script", args)
	var fields map[string]any
	if err := json.Unmarshal([]byte(bad.Content[0].Text), &fields); err != nil || !bad.IsError || bad.ScriptChecked || fields["exitCode"] != float64(0) || fields["status"] != "failed" || fields["difference"] == nil {
		t.Fatal(bad)
	}
	t.Log("original", fields["stdout"], fields["difference"])
	blocked := call(ctx, "run_pipeline", map[string]any{"steps": []any{
		map[string]any{"tool": "run_script", "arguments": args},
		map[string]any{"tool": "write_file", "arguments": map[string]any{"path": "blocked.txt", "content": "bad"}},
	}})
	if _, err := os.Stat(filepath.Join(dir, "blocked.txt")); !os.IsNotExist(err) || !blocked.IsError {
		t.Fatal(blocked)
	}
	args["code"] = strings.Replace(code, "set(xs)", "dict.fromkeys(xs)", 1) + "\ntime.sleep(0.25)"
	args["wait_sec"] = 0
	p := call(ctx, "run_script", args)
	if p.PendingJobID == "" || p.IsError || strings.Contains(p.Content[0].Text, "\"ok\"") || !strings.Contains(report("in_progress").Content[0].Text, p.PendingJobID) {
		t.Fatal(p)
	}
	fixed := call(ctx, "job_status", map[string]any{"job_id": p.PendingJobID})
	if fixed.IsError || !fixed.ScriptChecked || fixed.VerificationPassed {
		t.Fatal(fixed)
	}
	t.Log("corrected", fixed.Content[0].Text)
	report("done")
	card := b.WorkflowSnapshot()["progress"].(ProgressState)
	if !card.ScriptChecked || card.CheckPassed || card.FileWrites != 0 || card.PendingJobs != 0 {
		t.Fatal(card)
	}
}

func TestNodeChecks(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("Node missing")
	}
	b, dir := reliabilityHub(t)
	ctx := context.Background()
	call := b.server.CallToolInternal
	for _, c := range []struct {
		code, expected string
		pass           bool
	}{
		{"console.log('42')", "42", true}, {"console.log('42');process.exitCode=1", "42", false},
		{"console.log('42 logs')", "42", false}, {"console.log('42')", "43", false},
		{"console.log(' '.repeat(17000)+'42')", "42", true},
		{"console.log(' '.repeat(66000)+'42')", "42", false},
	} {
		x := call(ctx, "run_script", map[string]any{"runtime": "node", "code": "await new Promise(r=>setTimeout(r,120));" + c.code, "expected_json": c.expected, "wait_sec": 0})
		if x.PendingJobID == "" {
			t.Fatal(x)
		}
		res := call(ctx, "job_status", map[string]any{"job_id": x.PendingJobID})
		if res.IsError == c.pass || res.ScriptChecked != c.pass {
			t.Fatal(c)
		}
	}
	x := call(ctx, "run_script", map[string]any{"runtime": "node", "code": "import fs from 'node:fs';fs.writeFileSync('never.txt','oops')", "expected_json": "["})
	if _, err := os.Stat(filepath.Join(dir, "never.txt")); !os.IsNotExist(err) || !x.IsError {
		t.Fatal(x)
	}
}

func TestLongPipelineResume(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("Node missing")
	}
	b, _ := reliabilityHub(t)
	if err := b.cfgMgr.Update(func(c *config.Config) { c.MaxOutputChars = 1000 }); err != nil {
		t.Fatal(err)
	}
	call := b.server.CallToolInternal
	ctx := context.Background()
	script := func(code string, wait int) any {
		return map[string]any{"tool": "run_script", "arguments": map[string]any{"runtime": "node", "code": code, "wait_sec": wait, "expected_json": "42"}}
	}
	p := call(ctx, "run_pipeline", map[string]any{"stop_on_error": false, "steps": []any{
		script("console.log('X'.repeat(5000))", 10),
		script("await new Promise(r=>setTimeout(r,250));console.log(' '.repeat(9000)+'42')", 0),
		script("console.log(42)", 10),
	}})
	var fields struct {
		Failed    []int                              `json:"failed_steps"`
		Remaining int                                `json:"remaining_steps"`
		Next      struct{ Arguments map[string]any } `json:"next_call"`
	}
	if err := json.Unmarshal([]byte(p.Content[0].Text), &fields); err != nil || !p.IsError || p.PendingJobID == "" || fields.Next.Arguments["job_id"] != p.PendingJobID || fields.Remaining != 1 || len(fields.Failed) != 1 || fields.Failed[0] != 1 {
		t.Fatal(p)
	}
	end := call(ctx, "job_status", fields.Next.Arguments)
	if end.IsError || !end.ScriptChecked || !json.Valid([]byte(end.Content[0].Text)) || !strings.Contains(end.Content[0].Text, "truncated") || len([]rune(end.Content[0].Text)) > 1000 {
		t.Fatal(end)
	}
}
