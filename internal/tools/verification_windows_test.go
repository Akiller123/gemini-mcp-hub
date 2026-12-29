package tools

import (
	"context"
	"encoding/json"
	"gemini-mcp-hub/internal/mcp"
	"os"
	"path/filepath"
	"testing"
)

func TestVerifyExitAndBackgroundRollback(t *testing.T) {
	for _, tt := range []struct {
		name, command, want string
		wait                int
		modify              bool
	}{
		{"passed", "exit 0", "after", 10, false},
		{"failed", "exit 1", "before", 10, false},
		{"background_failure", "Start-Sleep -Milliseconds 500; exit 2", "before", 0, false},
		{"background_success", "Start-Sleep -Milliseconds 500; exit 0", "after", 0, false},
		{"new_edit", "Start-Sleep -Milliseconds 700; exit 3", "newer", 0, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			b, dir := reliabilityHub(t)
			path := filepath.Join(dir, "sample.txt")
			if err := os.WriteFile(path, []byte("before"), 0644); err != nil {
				t.Fatal(err)
			}
			ctx := mcp.WithSessionID(context.Background(), "check")
			report := func(status string) *mcp.ToolResult {
				return b.server.CallToolInternal(ctx, "update_progress", map[string]any{
					"title": "Verify sample", "steps": []any{map[string]any{"title": "Test", "status": status}},
				})
			}
			report("in_progress")
			result := b.server.CallToolInternal(ctx, "edit_and_verify", map[string]any{
				"path": "sample.txt", "target": "before", "replacement": "after", "verify_command": tt.command, "wait_sec": tt.wait,
			})
			if tt.wait == 0 {
				report("done")
				card := b.WorkflowSnapshot()["progress"].(ProgressState)
				if card.PendingJobs != 1 || card.CheckPassed {
					t.Fatalf("incorrect pending evidence: %+v", card)
				}
				if result.IsError || result.PendingJobID == "" || result.VerificationPassed {
					t.Fatalf("not pending: %+v", result)
				}
				if tt.modify {
					if err := os.WriteFile(path, []byte("newer"), 0644); err != nil {
						t.Fatal(err)
					}
				}
				result = b.server.CallToolInternal(ctx, "job_status", map[string]any{"job_id": result.PendingJobID, "wait_sec": 10})
			}
			var fields map[string]any
			if err := json.Unmarshal([]byte(result.Content[0].Text), &fields); err != nil {
				t.Fatal(result)
			}
			passed := tt.want == "after"
			report("done")
			card := b.WorkflowSnapshot()["progress"].(ProgressState)
			if card.PendingJobs != 0 || card.CheckPassed != passed || card.Status != "reported" {
				t.Fatalf("incorrect final evidence: %+v", card)
			}
			if result.VerificationPassed != passed || result.IsError == passed || fields["rolledBack"] != (tt.want == "before") {
				t.Fatalf("bad status: %+v", result)
			}
			if data, err := os.ReadFile(path); err != nil || string(data) != tt.want {
				t.Fatalf("wanted %s got %q %v", tt.want, data, err)
			}
		})
	}
}

func TestPipelineStopsOnFailedOrPendingCommand(t *testing.T) {
	for _, wait := range []int{0, 10} {
		b, dir := reliabilityHub(t)
		res := b.server.CallToolInternal(context.Background(), "run_pipeline", map[string]any{"steps": []any{
			map[string]any{"tool": "run_shell", "arguments": map[string]any{"command": "exit 3", "wait_sec": wait}},
			map[string]any{"tool": "write_file", "arguments": map[string]any{"path": "never.txt", "content": "wrong"}},
		}})
		if (wait == 0) != (res.PendingJobID != "") || (wait != 0) != res.IsError {
			t.Fatalf("bad pipeline: %+v", res)
		}
		if _, err := os.Stat(filepath.Join(dir, "never.txt")); !os.IsNotExist(err) {
			t.Fatal("unexpected write")
		}
		if wait == 0 {
			b.server.CallToolInternal(context.Background(), "job_status", map[string]any{"job_id": res.PendingJobID, "wait_sec": 10})
		}
	}
}
