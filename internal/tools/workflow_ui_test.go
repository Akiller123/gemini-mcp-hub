package tools

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/logger"
	"gemini-mcp-hub/internal/mcp"
	"gemini-mcp-hub/internal/security"
)

func TestWorkflowProgressAndChoiceRoundtrip(t *testing.T) {
	dir := t.TempDir()
	cfgMgr, err := config.Load(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	log, err := logger.New(dir, "INFO", 5, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()

	guard := security.NewGuard(cfgMgr)
	mcpSrv := mcp.NewServer(cfgMgr, log, guard)
	defer mcpSrv.Close()
	bundle := NewBundle(cfgMgr, log, guard)
	bundle.RegisterAll(mcpSrv)
	defer bundle.Shutdown()

	// 1. Update live step progress
	res := mcpSrv.CallToolInternal(context.Background(), "update_progress", map[string]any{
		"title": "Build IP Monitor",
		"focus": "Running unit tests...",
		"steps": []any{
			map[string]any{"title": "Scaffold Go module", "status": "done"},
			map[string]any{"title": "Implement STUN probe", "status": "in_progress"},
			map[string]any{"title": "Verify UI", "status": "pending"},
		},
	})
	if res.IsError {
		t.Fatalf("update_progress failed: %+v", res)
	}
	snap := bundle.WorkflowSnapshot()
	prog, ok := snap["progress"].(ProgressState)
	if !ok || !prog.Active || len(prog.Steps) != 3 || prog.Steps[1].Status != "in_progress" {
		t.Fatalf("unexpected progress snapshot: %+v", snap["progress"])
	}

	// 2. Ask user choice in a goroutine and answer it asynchronously -> must unblock immediately!
	doneCh := make(chan *mcp.ToolResult, 1)
	go func() {
		r := mcpSrv.CallToolInternal(context.Background(), "ask_user_choice", map[string]any{
			"title":    "选择前端方案",
			"question": "希望用哪种架构？",
			"options":  []any{"(推荐) 零依赖单文件", "Vite + React"},
			"wait_sec": 10,
		})
		doneCh <- r
	}()

	var promptID string
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s := bundle.WorkflowSnapshot()
		if list, ok := s["pendingChoices"].([]map[string]any); ok && len(list) == 1 {
			promptID, _ = list[0]["id"].(string)
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if promptID == "" {
		t.Fatal("pending choice prompt never appeared")
	}

	rawAns, _ := json.Marshal([]ChoiceAnswer{{
		Question: "希望用哪种架构？",
		Selected: []string{"(推荐) 零依赖单文件"},
	}})
	okAns, st := bundle.AnswerWorkflowChoiceJSON(promptID, rawAns, "", false)
	if !okAns || st != "answered" {
		t.Fatalf("AnswerWorkflowChoiceJSON failed: ok=%v st=%s", okAns, st)
	}

	select {
	case r := <-doneCh:
		if r.IsError || len(r.Content) == 0 {
			t.Fatalf("ask_user_choice returned error: %+v", r)
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(r.Content[0].Text), &parsed); err != nil {
			t.Fatalf("invalid json result: %v", err)
		}
		if parsed["status"] != "answered" {
			t.Fatalf("expected answered status, got %+v", parsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("ask_user_choice did not unblock after AnswerWorkflowChoiceJSON")
	}

	bundle.ClearWorkflowProgress()
	if bundle.WorkflowSnapshot()["progress"] != nil {
		t.Fatal("expected progress to be cleared")
	}
}

func TestWorkflowConcurrentMultiTaskIsolation(t *testing.T) {
	dir := t.TempDir()
	cfgMgr, err := config.Load(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	log, err := logger.New(dir, "INFO", 5, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()

	guard := security.NewGuard(cfgMgr)
	mcpSrv := mcp.NewServer(cfgMgr, log, guard)
	defer mcpSrv.Close()
	bundle := NewBundle(cfgMgr, log, guard)
	bundle.RegisterAll(mcpSrv)
	defer bundle.Shutdown()

	// Task A without task_id
	rA := mcpSrv.CallToolInternal(context.Background(), "update_progress", map[string]any{
		"title":   "任务A：构建监测页",
		"project": "gemini-stress-lab",
		"steps": []any{
			map[string]any{"title": "初始化", "status": "done"},
			map[string]any{"title": "联调接口", "status": "in_progress"},
		},
	})
	if rA.IsError {
		t.Fatalf("task A failed: %+v", rA)
	}
	var parsedA map[string]any
	_ = json.Unmarshal([]byte(rA.Content[0].Text), &parsedA)
	taskIDA, _ := parsedA["task_id"].(string)
	if taskIDA == "" {
		t.Fatalf("expected generated task_id for task A, got %+v", parsedA)
	}

	// Task B concurrently without task_id -> must NOT overwrite Task A!
	rB := mcpSrv.CallToolInternal(context.Background(), "update_progress", map[string]any{
		"title":   "任务B：生成文档",
		"project": "gemini-mcp-hub",
		"steps": []any{
			map[string]any{"title": "抓取截图", "status": "in_progress"},
			map[string]any{"title": "更新说明", "status": "pending"},
		},
	})
	if rB.IsError {
		t.Fatalf("task B failed: %+v", rB)
	}

	snap := bundle.WorkflowSnapshot()
	tasks, ok := snap["tasks"].([]ProgressState)
	if !ok || len(tasks) != 2 {
		t.Fatalf("expected 2 concurrent tasks, got %+v", snap["tasks"])
	}
	if snap["runningCount"] != 2 {
		t.Fatalf("expected runningCount=2, got %+v", snap["runningCount"])
	}

	// Complete Task A by task_id -> Task B remains running, runningCount=1, doneCount=1
	rA2 := mcpSrv.CallToolInternal(context.Background(), "update_progress", map[string]any{
		"task_id": taskIDA,
		"steps": []any{
			map[string]any{"title": "初始化", "status": "done"},
			map[string]any{"title": "联调接口", "status": "done"},
		},
	})
	if rA2.IsError {
		t.Fatalf("task A update failed: %+v", rA2)
	}
	snap2 := bundle.WorkflowSnapshot()
	if snap2["runningCount"] != 1 || snap2["doneCount"] != 1 {
		t.Fatalf("expected running=1 done=1, got running=%v done=%v", snap2["runningCount"], snap2["doneCount"])
	}
	tasks2 := snap2["tasks"].([]ProgressState)
	if tasks2[0].Title != "任务B：生成文档" || tasks2[0].Status != "running" {
		t.Fatalf("expected running task sorted first, got %+v", tasks2)
	}

	// Clear only completed tasks -> Task B stays intact
	bundle.ClearWorkflowProgressTask("", true)
	snap3 := bundle.WorkflowSnapshot()
	tasks3 := snap3["tasks"].([]ProgressState)
	if len(tasks3) != 1 || tasks3[0].Title != "任务B：生成文档" {
		t.Fatalf("expected only running task B after doneOnly clear, got %+v", tasks3)
	}
}

func TestWorkflowAutoTracksFollowUpToolsWithoutUpdateProgress(t *testing.T) {
	dir := t.TempDir()
	cfgMgr, err := config.Load(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	_ = cfgMgr.Update(func(c *config.Config) {
		c.AllowedRoots = []string{dir}
		c.DefaultWorkspaceDir = dir
	})
	log, err := logger.New(dir, "INFO", 5, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()

	guard := security.NewGuard(cfgMgr)
	mcpSrv := mcp.NewServer(cfgMgr, log, guard)
	defer mcpSrv.Close()
	bundle := NewBundle(cfgMgr, log, guard)
	bundle.RegisterAll(mcpSrv)
	defer bundle.Shutdown()

	ctxA := mcp.WithSessionID(context.Background(), "sess-aaaa1111")
	ctxB := mcp.WithSessionID(context.Background(), "sess-bbbb2222")

	// Session A calls write_file without ever calling update_progress -> auto progress card must appear!
	r1 := mcpSrv.CallToolInternal(ctxA, "write_file", map[string]any{
		"path":    filepath.Join(dir, "index.html"),
		"content": "<h1>hello</h1>",
	})
	if r1.IsError {
		t.Fatalf("write_file failed: %+v", r1)
	}

	// Session B calls write_file concurrently -> separate auto progress slot!
	r2 := mcpSrv.CallToolInternal(ctxB, "write_file", map[string]any{
		"path":    filepath.Join(dir, "style.css"),
		"content": "body{}",
	})
	if r2.IsError {
		t.Fatalf("write_file B failed: %+v", r2)
	}

	snap := bundle.WorkflowSnapshot()
	tasks, _ := snap["tasks"].([]ProgressState)
	if len(tasks) != 2 {
		t.Fatalf("expected 2 auto-tracked concurrent session tasks, got %+v", tasks)
	}
	if !tasks[0].Auto || !tasks[1].Auto {
		t.Fatalf("expected Auto=true on synthesized tasks: %+v", tasks)
	}

	// When Session A explicitly calls update_progress, it promotes/replaces Session A's auto card (no duplicate!)
	r3 := mcpSrv.CallToolInternal(ctxA, "update_progress", map[string]any{
		"title": "显式升级任务A",
		"steps": []any{
			map[string]any{"title": "步骤一", "status": "done"},
			map[string]any{"title": "步骤二", "status": "in_progress"},
		},
	})
	if r3.IsError {
		t.Fatalf("update_progress failed: %+v", r3)
	}
	snap2 := bundle.WorkflowSnapshot()
	tasks2, _ := snap2["tasks"].([]ProgressState)
	if len(tasks2) != 2 {
		t.Fatalf("expected Session A auto task to be promoted without duplicating, got %d tasks: %+v", len(tasks2), tasks2)
	}
}
