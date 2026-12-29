package tools

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"gemini-mcp-hub/internal/mcp"
)

// ProgressStep represents one step in an Antigravity-style live checklist.
type ProgressStep struct {
	seq    uint64
	Title  string `json:"title"`
	Status string `json:"status"` // pending | in_progress | done | skipped | failed
}

// ProgressState holds one live checklist shown in Gemini Web & Admin UI.
type ProgressState struct {
	VerificationPending bool           `json:"verificationPending,omitempty"`
	Continued           bool           `json:"continued,omitempty"`
	NextStep            string         `json:"nextStep"`
	ActiveAction        string         `json:"activeAction"`
	ActiveCount         int            `json:"activeCount"`
	LastAction          string         `json:"lastAction"`
	LastOutcome         string         `json:"lastOutcome"`
	SinceUpdateMs       int64          `json:"sinceUpdateMs"`
	Delivery            string         `json:"delivery,omitempty"`
	DeliveryError       string         `json:"deliveryError,omitempty"`
	PendingJobs         int            `json:"pendingJobs"`
	ToolCalls           int            `json:"toolCalls"`
	ToolErrors          int            `json:"toolErrors"`
	FileWrites          int            `json:"fileWrites"`
	BrowserAssertions   int            `json:"browserAssertions,omitempty"`
	BrowserAudits       int            `json:"browserAudits,omitempty"`
	ScriptChecked       bool           `json:"scriptChecked"`
	CheckPassed         bool           `json:"checkPassed"`
	Evidence            string         `json:"evidence"`
	ID                  string         `json:"id"`
	TaskID              string         `json:"taskId"`
	Title               string         `json:"title"`
	Focus               string         `json:"focus"`
	Project             string         `json:"project,omitempty"`
	ChatID              string         `json:"chatId,omitempty"`
	Status              string         `json:"status"` // running | reported | idle | failed
	Auto                bool           `json:"auto,omitempty"`
	Steps               []ProgressStep `json:"steps"`
	StartedAt           string         `json:"startedAt"`
	UpdatedAt           string         `json:"updatedAt"`
	ElapsedMs           int64          `json:"elapsedMs"`
	Active              bool           `json:"active"`
}

type progressEntry struct {
	htmlCandidate    string
	pages            []webProof
	lastEditMS       int64
	contentRevision  uint64
	workspaceKey     string
	nextStep         string
	lastTool         string
	lastResult       string
	state            *ProgressState
	sessionID        string
	startedTime      time.Time
	updatedTime      time.Time
	doneTime         time.Time
	lastToolDoneTime time.Time
	inFlightTools    int
	liveActions      map[uint64]string
	lastAction       string
	pending          map[string]bool
}

// ChoiceQuestion represents a single interactive multiple-choice question.
type ChoiceQuestion struct {
	Question    string   `json:"question"`
	Options     []string `json:"options"`
	MultiSelect bool     `json:"multi_select,omitempty"`
}

// ChoiceAnswer stores the user's selected options for a question.
type ChoiceAnswer struct {
	Question   string   `json:"question"`
	Selected   []string `json:"selected"`
	CustomText string   `json:"custom_text,omitempty"`
}

// ChoicePrompt is a live interactive choice card rendered in Gemini Web & Admin UI.
type ChoicePrompt struct {
	ID          string           `json:"id"`
	Title       string           `json:"title"`
	Questions   []ChoiceQuestion `json:"questions"`
	AllowCustom bool             `json:"allowCustom"`
	Status      string           `json:"status"` // pending | answered | cancelled
	CreatedAt   string           `json:"createdAt"`
	AnsweredAt  string           `json:"answeredAt,omitempty"`
	Answers     []ChoiceAnswer   `json:"answers,omitempty"`
	Note        string           `json:"note,omitempty"`

	doneCh chan struct{}
	once   sync.Once
}

func (p *ChoicePrompt) closeDone() {
	p.once.Do(func() {
		if p.doneCh != nil {
			close(p.doneCh)
		}
	})
}

func (p *ChoicePrompt) clone() map[string]any {
	qs := make([]ChoiceQuestion, len(p.Questions))
	for i, q := range p.Questions {
		cp := q
		cp.Options = append([]string(nil), q.Options...)
		qs[i] = cp
	}
	ans := make([]ChoiceAnswer, len(p.Answers))
	for i, a := range p.Answers {
		cp := a
		cp.Selected = append([]string(nil), a.Selected...)
		ans[i] = cp
	}
	return map[string]any{
		"id":          p.ID,
		"title":       p.Title,
		"questions":   qs,
		"allowCustom": p.AllowCustom,
		"status":      p.Status,
		"createdAt":   p.CreatedAt,
		"answeredAt":  p.AnsweredAt,
		"answers":     ans,
		"note":        p.Note,
	}
}

type workflowUIStore struct {
	mu          sync.Mutex
	tasks       map[string]*progressEntry
	choices     map[string]*ChoicePrompt
	choiceOrder []string
}

func newWorkflowUIStore() *workflowUIStore {
	return &workflowUIStore{
		tasks:   make(map[string]*progressEntry),
		choices: make(map[string]*ChoicePrompt),
	}
}

func randomUIID(prefix string) string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return prefix + "-" + hex.EncodeToString(b)
}

func (b *Bundle) registerWorkflowUITools(s *mcp.Server) {
	s.SetToolObserver(b.ObserveToolExecution)
	s.Register(&mcp.ToolDef{
		Name:        "update_progress",
		Description: "Report progress, then continue the first unfinished step. Reuse task_id. Include the main deliverable at completion. For browser or visual checks use preview_media then browser_control on that URL after edits. Follow next_call and retry; if blocked use failed or skipped with a reason.",
		InputSchema: schemaObj(map[string]any{
			"next_step":   schemaStr("Short next action for a future resume. Omit commands, credentials and user data. Set empty when finished."),
			"task_id":     schemaStr("Stable task identifier (optional on first call — auto-generated and returned; pass it back on subsequent updates to keep concurrent tasks isolated)"),
			"title":       schemaStr("Short mission title (e.g. '构建实时网络监控应用')"),
			"focus":       schemaStr("Concise live status phrase of current action (optional, e.g. '正在编译并运行测试...')"),
			"project":     schemaStr("Optional project/workspace label for multi-task grouping"),
			"deliverable": schemaStr("Main local output file path for final confirmation, preferably relative to the workspace. Omit for advice or non-file tasks."),
			"chat_id":     schemaStr("Copy the supplied chat_id=gh-… marker exactly into each update. Omit if unknown. Never use the project name as chat_id."),
			"steps": map[string]any{
				"type":        "array",
				"description": "Full ordered list of steps (up to 12). Each item has {title, status}.",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"title":  schemaStr("Short imperative step title (2-8 words)"),
						"status": schemaStr("One of: pending, in_progress, done, skipped, failed"),
					},
					"required": []string{"title", "status"},
				},
			},
			"clear": schemaBool("Dismiss this task_id or tasks in the current identified session"),
		}, nil),
		Annotations: readOnlyAnnot("Update live step progress card"),
		Handler:     b.handleUpdateProgress,
	})

	s.Register(&mcp.ToolDef{
		Name:        "ask_user_choice",
		Description: "Pop up an interactive clickable choice / confirmation card directly inside the user's Gemini Web page & Dashboard, and wait for the user's click before continuing! Use this instead of plain-text A/B/C questions whenever you need the user to pick an option, clarify requirements, or confirm a risky action.",
		InputSchema: schemaObj(map[string]any{
			"action":    schemaStr("One of: ask (default), wait (continue waiting for an existing prompt_id), cancel"),
			"prompt_id": schemaStr("Existing prompt ID (required for action='wait' or 'cancel')"),
			"title":     schemaStr("Card heading (e.g. '请选择技术栈与方案')"),
			"question":  schemaStr("Single question text (shorthand when asking 1 question)"),
			"options": map[string]any{
				"type":        "array",
				"description": "Selectable option labels for single-question shorthand (prefix recommended choice with '(推荐) ')",
				"items":       map[string]any{"type": "string"},
			},
			"multi_select": schemaBool("Allow selecting multiple options for single-question shorthand (default false)"),
			"questions": map[string]any{
				"type":        "array",
				"description": "Multiple questions list: [{question, options: [...], multi_select?: bool}]",
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"question":     schemaStr("Question prompt"),
						"options":      map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
						"multi_select": schemaBool("Whether multiple options can be selected"),
					},
					"required": []string{"question", "options"},
				},
			},
			"allow_custom": schemaBool("Show an optional custom text input box inside the choice card (default true)"),
			"wait_sec":     schemaInt("Seconds to wait for the user's click before returning pending (default 45, max 55)"),
		}, nil),
		Annotations: readOnlyAnnot("Ask interactive multiple-choice question"),
		Handler:     b.handleAskUserChoice,
	})
}

func normalizeStepStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "pending", "in_progress", "done", "skipped", "failed":
		return strings.ToLower(strings.TrimSpace(raw))
	case "running", "active":
		return "in_progress"
	case "completed", "complete", "ok":
		return "done"
	default:
		return "pending"
	}
}

func deriveProgressStatus(steps []ProgressStep) string {
	if len(steps) == 0 {
		return "running"
	}
	hasIncomplete := false
	hasFailed := false
	for _, s := range steps {
		if s.Status == "pending" || s.Status == "in_progress" {
			hasIncomplete = true
		} else if s.Status == "failed" {
			hasFailed = true
		}
	}
	if hasIncomplete {
		return "running"
	}
	if hasFailed {
		return "failed"
	}
	return "reported"
}

func normProgressTitle(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.Join(strings.Fields(s), " ")
	return s
}

func (e *progressEntry) outstanding() bool {
	return (e.state.Active && e.state.Status == "running") || e.inFlightTools > 0 || len(e.pending) > 0
}

func (b *Bundle) pruneTasksLocked(now time.Time) {
	const maxTasks = 10
	// Remove finished tasks older than 30 minutes when multiple tasks exist
	if len(b.wfUI.tasks) > 1 {
		for id, ent := range b.wfUI.tasks {
			if !ent.outstanding() && !ent.doneTime.IsZero() && now.Sub(ent.doneTime) > 30*time.Minute {
				delete(b.wfUI.tasks, id)
			}
		}
	}
	for len(b.wfUI.tasks) > maxTasks {
		var victimID string
		var victimTime time.Time
		// Prefer evicting oldest completed/failed task first
		for id, ent := range b.wfUI.tasks {
			if !ent.outstanding() {
				if victimID == "" || ent.updatedTime.Before(victimTime) {
					victimID = id
					victimTime = ent.updatedTime
				}
			}
		}
		if victimID == "" {
			for id, ent := range b.wfUI.tasks {
				if victimID == "" || ent.updatedTime.Before(victimTime) {
					victimID = id
					victimTime = ent.updatedTime
				}
			}
		}
		if victimID == "" {
			break
		}
		delete(b.wfUI.tasks, victimID)
	}
}

// checkDelivery inspects metadata only. It neither publishes the file nor invokes a model.
func (b *Bundle) checkDelivery(ctx context.Context, path string) (string, string) {
	cfg := b.cfgMgr.Get()
	if cfg.WorkspaceLock && cfg.Workspace(ctx) != cfg.DefaultWorkspaceDir {
		return "", "工作区已切换，请切回原项目再核对"
	}
	resolved, err := b.guard.ResolvePathContext(ctx, path, false)
	if err != nil {
		return "", "路径不在可访问范围内"
	}
	if cfg.WorkspaceLock {
		root, err := b.guard.ResolvePathContext(ctx, cfg.Workspace(ctx), false)
		if err != nil {
			return "", "无法确认项目目录"
		}
		rel, err := filepath.Rel(root, resolved)
		if err != nil || !filepath.IsLocal(rel) {
			return "", "文件不在当前项目内"
		}
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", "文件不存在或无法读取"
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return "", "请提供非空的普通文件"
	}
	return fmt.Sprintf("%s（%d 字节）", filepath.Base(resolved), info.Size()), ""
}

// A matching checklist is a display hint only. Each MCP session still owns
// its own task, tool observations and pending jobs.
func repeatedPlan(old *progressEntry, workspace, chat, title, project string, steps []ProgressStep) bool {
	if old == nil || old.state == nil || old.workspaceKey != workspace || old.inFlightTools != 0 || len(old.pending) != 0 {
		return false
	}
	prev := old.state
	if prev.Auto || prev.Status != "running" || !prev.Active || prev.ChatID != chat || len(chat) != 19 || !strings.HasPrefix(chat, "gh-") {
		return false
	}
	if _, err := hex.DecodeString(chat[3:]); err != nil {
		return false
	}
	if title == "" || normProgressTitle(prev.Title) != normProgressTitle(title) || project != prev.Project || len(steps) == 0 || len(steps) != len(prev.Steps) {
		return false
	}
	for i, step := range steps {
		orig := prev.Steps[i]
		if normProgressTitle(step.Title) != normProgressTitle(orig.Title) || (orig.Status == "done" && step.Status != "done") {
			return false
		}
	}
	return true
}

func (b *Bundle) handleUpdateProgress(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) {
	taskID := strings.TrimSpace(strArg(args, "task_id", ""))
	sid := mcp.SessionIDFromContext(ctx)
	key := workspaceKey(b.cfgMgr.Get().Workspace(ctx))
	if boolArg(args, "clear", false) {
		b.wfUI.mu.Lock()
		defer b.wfUI.mu.Unlock()
		for id, item := range b.wfUI.tasks {
			if item.sessionID == sid && item.workspaceKey == key && (id == taskID || (taskID == "" && sid != "")) {
				if err := b.saveNoteLocked(item, true); err != nil {
					return nil, err
				}
				delete(b.wfUI.tasks, id)
			}
		}
		return mcp.JSONResult(map[string]any{"ok": true, "cleared": true, "task_id": taskID}), nil
	}

	title := strings.TrimSpace(strArg(args, "title", ""))
	focus := strings.TrimSpace(strArg(args, "focus", ""))
	project := strings.TrimSpace(strArg(args, "project", ""))
	chatID := strings.TrimSpace(strArg(args, "chat_id", ""))
	output := strings.TrimSpace(strArg(args, "deliverable", ""))
	var delivery, deliveryError string
	var resolved string
	if output != "" {
		delivery, deliveryError = b.checkDelivery(ctx, output)
		if deliveryError == "" {
			resolved, _ = b.guard.ResolvePathContext(ctx, output, false)
		}
	}
	if project == "" && b.cfgMgr != nil {
		if ws := strings.TrimSpace(b.cfgMgr.Get().Workspace(ctx)); ws != "" {
			project = filepath.Base(filepath.Clean(ws))
		}
	}

	var steps []ProgressStep
	if rawList, ok := args["steps"].([]any); ok {
		for i, item := range rawList {
			if i >= 12 {
				break
			}
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			stTitle := strings.TrimSpace(strArg(m, "title", ""))
			if stTitle == "" {
				continue
			}
			steps = append(steps, ProgressStep{
				Title:  stTitle,
				Status: normalizeStepStatus(strArg(m, "status", "pending")),
			})
		}
	}

	now := time.Now()
	b.wfUI.mu.Lock()
	defer b.wfUI.mu.Unlock()

	var ent *progressEntry
	forked := false
	// 1. Exact task_id match
	if taskID != "" {
		ent = b.wfUI.tasks[taskID]
		if ent != nil && ent.sessionID != sid && repeatedPlan(ent, key, chatID, title, project, steps) {
			// Do not edit the prior session or copy its counters. Only the
			// supplied report is used to create a session-local checklist.
			ent = nil
			taskID = ""
			forked = true
		}
		if ent != nil && (ent.sessionID != sid || ent.workspaceKey != key || ent.state.Auto) {
			return nil, errors.New("task_id belongs to another session or tool tracker; start a new task without task_id. Keep the same supplied chat_id and current steps. Verify files before resuming.")
		}
	}
	// 2. Fallback match by normalized title (preferring same session if present)
	if ent != nil && chatID != "" && ent.state.ChatID != "" && chatID != ent.state.ChatID {
		return nil, errors.New("task_id belongs to a different conversation; use a fresh checklist")
	}
	if ent == nil && taskID == "" && title != "" {
		nt := normProgressTitle(title)
		var best *progressEntry
		for _, cand := range b.wfUI.tasks {
			if !cand.state.Active || cand.state.Auto {
				continue
			}
			if normProgressTitle(cand.state.Title) == nt {
				if cand.sessionID != sid || cand.workspaceKey != key || cand.state.ChatID != chatID || (project != "" && cand.state.Project != project) {
					continue
				}
				if best == nil || cand.updatedTime.After(best.updatedTime) {
					best = cand
				}
			}
		}
		ent = best
	}
	if ent == nil && taskID == "" && title == "" {
		for _, cand := range b.wfUI.tasks {
			if cand.sessionID == sid && cand.workspaceKey == key && cand.state.Active && !cand.state.Auto && cand.state.Status == "running" {
				if ent != nil {
					return nil, errors.New("multiple running tasks; specify task_id")
				}
				ent = cand
			}
		}
		if ent == nil {
			return nil, errors.New("provide a title to start a new task")
		}
	}

	hasIncompleteNew := false
	for _, s := range steps {
		if s.Status == "pending" || s.Status == "in_progress" {
			hasIncompleteNew = true
			break
		}
	}

	// If matching an already-finished task with a brand new incomplete run, reset its timer cleanly
	if ent != nil && ent.state.Status != "running" && hasIncompleteNew && len(ent.pending) == 0 && ent.inFlightTools == 0 {
		ent.startedTime = now
		ent.doneTime = time.Time{}
		ent.state.StartedAt = now.Format(time.RFC3339)
		ent.state.ElapsedMs = 0
		ent.state.ToolCalls, ent.state.ToolErrors, ent.state.FileWrites, ent.state.CheckPassed = 0, 0, 0, false
		ent.pending = nil
		ent.state.PendingJobs = 0
		ent.state.ScriptChecked = false
		ent.invalidateChecks()
		ent.htmlCandidate = ""
		ent.lastTool, ent.lastResult, ent.nextStep, ent.lastAction = "", "", "", ""
	}

	if ent == nil {
		id := taskID
		if id == "" {
			id = randomUIID("task")
		}
		ent = &progressEntry{
			workspaceKey: key,
			sessionID:    sid,
			startedTime:  now,
			updatedTime:  now,
			state: &ProgressState{
				ID:        id,
				TaskID:    id,
				Project:   project,
				ChatID:    chatID,
				Status:    "running",
				StartedAt: now.Format(time.RFC3339),
				Active:    true,
			},
		}
		// Retire a passive card on promotion, without crediting earlier tools to a new task.
		if sid != "" {
			for autoID, item := range b.wfUI.tasks {
				if item.sessionID == sid && item.workspaceKey == key && item.state.Auto && item.inFlightTools == 0 && len(item.pending) == 0 {
					delete(b.wfUI.tasks, autoID)
				}
			}
		}
		b.wfUI.tasks[id] = ent
	}

	if title != "" {
		ent.state.Title = title
	}
	if project != "" && ent.state.Project == "" {
		ent.state.Project = project
	}
	if chatID != "" {
		ent.state.ChatID = chatID
	}
	if focus != "" || len(steps) > 0 {
		if focus != "" {
			ent.state.Focus = focus
		} else if !hasIncompleteNew {
			ent.state.Focus = ""
		}
	}
	if len(steps) > 0 {
		ent.state.Steps = steps
	}

	prevStatus := ent.state.Status
	ent.state.Auto = false
	ent.state.Status = deriveProgressStatus(ent.state.Steps)
	if output != "" && deliveryError == "" {
		ent.htmlCandidate = ""
		if isHTMLPath(output) {
			ent.htmlCandidate = output
		}
	}
	if output == "" && ent.htmlCandidate != "" && ent.state.Status == "reported" {
		for _, step := range ent.state.Steps {
			if web, _ := browserClaim(step.Title); web && step.Status == "done" {
				output = ent.htmlCandidate
				delivery, deliveryError = b.checkDelivery(ctx, output)
				if deliveryError == "" {
					resolved, _ = b.guard.ResolvePathContext(ctx, output, false)
				}
				break
			}
		}
	}
	if next, ok := args["next_step"].(string); ok {
		ent.nextStep = next
	} else if len(steps) > 0 {
		ent.nextStep = firstUnfinished(steps)
	}
	if ent.state.Status == "reported" && deliveryError == "" && len(ent.pending) == 0 {
		ent.nextStep = ""
	}
	if output != "" || ent.state.Status == "running" {
		if ent.state.DeliveryError != "" && deliveryError == "" && focus == "" {
			ent.state.Focus = ""
		}
		ent.state.Delivery = delivery
		ent.state.DeliveryError = deliveryError
	}
	if ent.state.DeliveryError != "" {
		ent.state.Status = "failed"
		ent.state.Focus = "未确认交付文件 · " + ent.state.DeliveryError
		// Keep the reported checklist intact, separate from the file check.
	}
	needsTest := ent.checkWebClaim(output, resolved)
	if ent.state.Status == "running" && ent.nextStep == "" {
		ent.nextStep = firstUnfinished(ent.state.Steps)
	}
	ent.updatedTime = now
	ent.state.UpdatedAt = now.Format(time.RFC3339)
	ent.state.Active = true

	if ent.state.Status == "running" {
		ent.state.ElapsedMs = time.Since(ent.startedTime).Milliseconds()
		ent.doneTime = time.Time{}
	} else {
		if prevStatus == "running" || ent.doneTime.IsZero() {
			ent.state.ElapsedMs = time.Since(ent.startedTime).Milliseconds()
			ent.doneTime = now
		}
	}

	// Retire only the older display when a new session explicitly repeats
	// the same tagged plan. Never retire an active tool or uncollected job.
	for _, prior := range b.wfUI.tasks {
		if prior == ent || prior.sessionID == sid || !prior.startedTime.Before(ent.startedTime) ||
			!repeatedPlan(prior, key, chatID, title, project, steps) {
			continue
		}
		prior.state.Active = false
		prior.doneTime = now
		ent.state.Continued = true
	}
	b.pruneTasksLocked(now)

	doneCnt := 0
	for _, s := range ent.state.Steps {
		if s.Status == "done" {
			doneCnt++
		}
	}
	guidance := ""
	if ent.state.DeliveryError != "" {
		guidance = "Do not claim delivery. Check the project path, create or repair the file, verify the content, and retry with the same task_id, steps and deliverable."
	} else if needsTest {
		guidance = "Verification step reopened. Continue now: call preview_media, then its browser_control next_call on the current file. Inspect the screenshot, test the main interaction, repair and retest before reporting done with the same task_id and deliverable. If blocked, mark that step failed or skipped and explain the limitation. Do not repeat completed writes."
	} else if ent.state.Status == "running" {
		guidance = "Progress saved. Continue the unfinished work now, without asking for another prompt. Check existing results first. If blocked, state the concrete blocker. Respect user stops and required permissions."
	} else if ent.state.Status == "reported" {
		switch {
		case ent.state.PendingJobs > 0:
			guidance = "Local job results are outstanding. Check job_status before claiming completion."
		case ent.inFlightTools > 0:
			guidance = "A local tool is still running. Read its result before reporting completion."
		case (strings.EqualFold(filepath.Ext(output), ".html") || strings.EqualFold(filepath.Ext(output), ".htm")) && (ent.state.BrowserAssertions == 0 || ent.state.BrowserAudits == 0):
			guidance = "HTML exists. No complete pair of browser checks recorded since the latest observed edit. For a web app, reopen the current preview, perform a real interaction, assert_text on the expected result, and run dom_audit at desktop and mobile sizes. Report untested cases if blocked."
		case ent.state.ToolCalls == 0 && ent.state.Delivery == "":
			guidance = "No local execution linked. If local output was requested, produce it in the assigned workspace and verify it before claiming delivery. A Canvas preview alone is not a local file."
		case ent.state.ToolErrors > 0:
			guidance = "Local calls failed. Check recovery and disclose unresolved failures."
		case !ent.state.CheckPassed && !ent.state.ScriptChecked && ent.state.BrowserAssertions == 0 && ent.state.BrowserAudits == 0:
			guidance = "No successful edit_and_verify recorded. Report only checks you actually ran, with their results."
		}
	}
	outstanding := make([]string, 0, len(ent.pending))
	for id := range ent.pending {
		outstanding = append(outstanding, id)
	}
	sort.Strings(outstanding)
	if forked {
		guidance = "New MCP session. Reuse the returned task_id and the same chat_id. Check existing output before repeating any step. " + guidance
	}
	saved := b.saveNoteLocked(ent, false) == nil
	if !saved {
		guidance += " Resume notes could not be saved. Keep the last confirmed step in your reply."
	}
	response := map[string]any{
		"browserAssertions": ent.state.BrowserAssertions,
		"browserAudits":     ent.state.BrowserAudits,
		"new_session":       forked,
		"scriptChecked":     ent.state.ScriptChecked,
		"resume_saved":      saved,
		"pending_job_ids":   outstanding,
		"guidance":          guidance,
		"pendingJobs":       ent.state.PendingJobs,
		"ok":                ent.state.DeliveryError == "" && !needsTest,
		"delivery":          ent.state.Delivery,
		"deliveryError":     ent.state.DeliveryError,
		"id":                ent.state.ID,
		"task_id":           ent.state.TaskID,
		"status":            ent.state.Status,
		"evidence":          ent.state.evidence(),
		"toolCalls":         ent.state.ToolCalls,
		"checkPassed":       ent.state.CheckPassed,
		"done":              doneCnt,
		"total":             len(ent.state.Steps),
		"elapsedSec":        ent.state.ElapsedMs / 1000,
	}
	if ent.state.Status == "running" {
		response["unfinished_step"] = firstUnfinished(ent.state.Steps)
		response["next_step"] = truncateHeadRunes(b.guard.RedactOutput(ent.nextStep), 240, "…")
	}
	if needsTest {
		response["verification_pending"] = true
		response["next_call"] = map[string]any{"tool": "preview_media", "arguments": map[string]any{"path": output}}
	} else if web, _ := browserClaim(firstUnfinished(ent.state.Steps)); web && ent.state.Status == "running" && ent.htmlCandidate != "" && len(ent.pages) == 0 && ent.inFlightTools == 0 {
		response["next_call"] = map[string]any{"tool": "preview_media", "arguments": map[string]any{"path": ent.htmlCandidate}}
	}
	if len(outstanding) > 0 {
		response["next_call"] = pollJob(outstanding[0])
	}
	return mcp.JSONResult(response), nil
}

func describeToolAction(toolName string, args map[string]any) string {
	baseOf := func(k string) string {
		p := strings.TrimSpace(strArg(args, k, ""))
		if p == "" {
			return ""
		}
		b := filepath.Base(filepath.Clean(p))
		if b == "." || b == string(os.PathSeparator) {
			return ""
		}
		return b
	}
	switch toolName {
	case "write_file":
		if bn := baseOf("path"); bn != "" {
			return "写入文件 " + bn
		}
		return "写入本地文件"
	case "edit_file":
		if bn := baseOf("path"); bn != "" {
			return "修改文件 " + bn
		}
		return "修改本地代码"
	case "edit_and_verify":
		if bn := baseOf("path"); bn != "" {
			return "修改并校验 " + bn
		}
		return "改码并自动校验"
	case "read_file", "batch_read", "code_outline":
		return "读取与分析代码"
	case "project_bootstrap", "find_files", "grep_search":
		return "扫描工作区与检索项目"
	case "run_shell":
		return "执行本机命令"
	case "run_script":
		switch strings.ToLower(strArg(args, "runtime", "")) {
		case "python", "py":
			return "运行 Python 脚本"
		case "node", "js", "javascript":
			return "运行 Node.js 脚本"
		}
		return "运行本机脚本"
	case "run_pipeline":
		return "执行多步本机流水线"
	case "browser_control":
		return "调用后台浏览器"
	case "sandbox_desktop":
		return "后台隔离桌面操作"
	case "window_control":
		return "后台窗口静默控制"
	case "preview_media":
		if bn := baseOf("path"); bn != "" {
			return "预览 " + bn
		}
		return "生成预览"
	case "git_action":
		return "执行 Git 版本管理"
	case "fs_manage":
		return "整理工作区目录文件"
	case "job_status":
		return "查询后台任务"
	case "manage_process":
		return "管理本机后台进程"
	case "local_memory":
		return "同步项目记忆"
	default:
		return "执行工具 " + toolName
	}
}

// ObserveToolExecution binds the result to the entry selected at the start.
// Names, short session prefixes and call order cannot identify concurrent calls.
func (b *Bundle) ObserveToolExecution(ctx context.Context, name string, args map[string]any) func(*mcp.ToolResult) {
	switch name {
	case "update_progress", "ask_user_choice", "hub_logs", "run_pipeline", "project_bootstrap":
		return nil // pipeline children are observed individually
	}
	sid := mcp.SessionIDFromContext(ctx)
	now := time.Now()
	label := describeToolAction(name, args)
	key := workspaceKey(b.cfgMgr.Get().Workspace(ctx))
	project := ""
	if b.cfgMgr != nil {
		project = filepath.Base(b.cfgMgr.Get().Workspace(ctx))
	}
	b.wfUI.mu.Lock()
	defer b.wfUI.mu.Unlock()
	var ent, auto *progressEntry
	matches := 0
	for _, item := range b.wfUI.tasks {
		if item.sessionID != sid || item.workspaceKey != key || !item.state.Active {
			continue
		}
		if name == "job_status" && item.pending[strArg(args, "job_id", "")] {
			ent = item
			matches = 1
			break
		}
		if item.state.Auto {
			auto = item
			continue
		}
		if sid != "" && item.state.Status == "running" {
			ent = item
			matches++
		}
	}
	// Without a unique owner, keep tool observations separate from model claims.
	if matches != 1 {
		ent = auto
		if ent != nil && ent.inFlightTools == 0 && len(ent.pending) == 0 && now.Sub(ent.lastToolDoneTime) > 8*time.Second {
			delete(b.wfUI.tasks, ent.state.ID)
			ent = nil
		}
		if ent == nil {
			id := randomUIID("auto")
			title := "本机工具"
			if project != "" {
				title += " · " + project
			}
			ent = &progressEntry{workspaceKey: key, sessionID: sid, startedTime: now, state: &ProgressState{
				ID: id, TaskID: id, Title: title, Project: project, Auto: true, Active: true, StartedAt: now.Format(time.RFC3339),
			}}
			b.wfUI.tasks[id] = ent
		}
	}
	revision := ent.contentRevision
	ent.inFlightTools++
	ent.updatedTime = now
	st := ent.state
	st.UpdatedAt = now.Format(time.RFC3339)
	seq := nextUniqueSeq()
	if ent.liveActions == nil {
		ent.liveActions = make(map[uint64]string)
	}
	ent.liveActions[seq] = label
	if st.Auto {
		ent.doneTime = time.Time{}
		st.Status = "running"
		st.Focus = "正在" + label + "…"
		if len(st.Steps) >= 10 {
			st.Steps = st.Steps[1:]
		}
		st.Steps = append(st.Steps, ProgressStep{Title: label, Status: "in_progress", seq: seq})
	}
	b.pruneTasksLocked(now)
	return func(result *mcp.ToolResult) {
		pages := b.observedPages(result)
		b.wfUI.mu.Lock()
		defer b.wfUI.mu.Unlock()
		if b.wfUI.tasks[st.ID] != ent {
			return
		}
		ent.inFlightTools--
		delete(ent.liveActions, seq)
		now := time.Now()
		ent.updatedTime = now
		ent.lastToolDoneTime = now
		st.UpdatedAt = now.Format(time.RFC3339)
		status := "done"
		st.ToolCalls++
		jobID := strArg(args, "job_id", "")
		tracked := ent.pending[jobID]
		if result != nil && result.PendingJobID != "" && name != "job_status" {
			if ent.pending == nil {
				ent.pending = map[string]bool{}
			}
			ent.pending[result.PendingJobID] = true
		} else if name == "job_status" && tracked && result != nil && result.PendingJobID == "" {
			delete(ent.pending, jobID)
		}
		st.PendingJobs = len(ent.pending)
		if result != nil && !result.IsError {
			switch name {
			case "write_file", "edit_file", "edit_and_verify":
				ent.invalidateChecks()
				if path := strArg(args, "path", ""); isHTMLPath(path) && ent.htmlCandidate == "" {
					ent.htmlCandidate = path
				}
			case "fs_manage":
				switch strArg(args, "action", "") {
				case "copy", "move", "delete", "restore_checkpoint":
					ent.invalidateChecks()
				}
			case "browser_control":
				if revision == ent.contentRevision {
					ent.recordPages(pages)
					st.BrowserAssertions += result.BrowserAssertions
					st.BrowserAudits += result.BrowserAudits
				}
			}
		}
		if name == "browser_control" && (result == nil || result.IsError) {
			ent.pages = nil
			st.BrowserAssertions, st.BrowserAudits = 0, 0
			ent.contentRevision++
		}
		if result == nil || result.IsError {
			st.ToolErrors++
			status = "failed"
		} else if result.PendingJobID != "" {
			status = "submitted"
		} else {
			if name == "write_file" || name == "edit_file" || name == "edit_and_verify" {
				st.FileWrites++
			}
			if result.ScriptChecked && (name == "run_script" || (name == "job_status" && tracked)) {
				st.ScriptChecked = true
			}
			if result.VerificationPassed && (name == "edit_and_verify" || (name == "job_status" && tracked)) {
				if name == "job_status" {
					st.FileWrites++
				}
				st.CheckPassed = true
			}
		}
		ent.lastTool = name
		ent.lastResult = status
		ent.lastAction = label
		if !st.Auto {
			if !ent.outstanding() {
				ent.doneTime = now
				st.ElapsedMs = now.Sub(ent.startedTime).Milliseconds()
			}
			if err := b.saveNoteLocked(ent, false); err != nil {
				b.log.Warn("workflow", "Could not save task summary", map[string]any{"task": st.ID})
			}
			return
		}
		for i := range st.Steps {
			if st.Steps[i].seq == seq {
				st.Steps[i].Status = status
				break
			}
		}
		if ent.inFlightTools == 0 {
			st.Focus = "等待下一步"
		}
		st.ElapsedMs = now.Sub(ent.startedTime).Milliseconds()
	}
}

// Checks before a later file mutation cannot establish the new result.
func (e *progressEntry) invalidateChecks() {
	e.noteEdit()
	e.contentRevision++
	e.state.BrowserAssertions, e.state.BrowserAudits = 0, 0
	e.state.ScriptChecked, e.state.CheckPassed = false, false
}

// Evidence is factual, independent of the model's checklist status.
func (s ProgressState) evidence() string {
	var parts []string
	if s.VerificationPending {
		parts = append(parts, "网页验证步骤已退回")
	}
	if s.Continued {
		parts = append(parts, "已在新会话续接，统计仅含当前会话")
	}
	if s.DeliveryError != "" {
		parts = append(parts, "交付文件未确认")
	} else if s.Delivery != "" {
		parts = append(parts, "文件存在 "+s.Delivery)
	}
	if s.ToolCalls == 0 {
		return strings.Join(append(parts, "未关联到本机工具记录"), " · ")
	}
	parts = append(parts, fmt.Sprintf("本机调用 %d 次", s.ToolCalls))
	if s.FileWrites > 0 {
		parts = append(parts, fmt.Sprintf("写入 %d 次", s.FileWrites))
	}
	if s.PendingJobs > 0 {
		parts = append(parts, fmt.Sprintf("后台结果待查 %d 项", s.PendingJobs))
	}
	if s.ScriptChecked {
		parts = append(parts, "有脚本输出校验通过")
	}
	if s.BrowserAssertions > 0 || s.BrowserAudits > 0 {
		parts = append(parts, fmt.Sprintf("网页文本断言通过 %d 项，页面检查通过 %d 次", s.BrowserAssertions, s.BrowserAudits))
	}
	if s.CheckPassed {
		parts = append(parts, "有编辑校验通过")
	} else if !s.ScriptChecked && s.BrowserAssertions == 0 && s.BrowserAudits == 0 {
		parts = append(parts, "未记录编辑校验通过")
	}
	if s.ToolErrors > 0 {
		parts = append(parts, fmt.Sprintf("失败 %d 次", s.ToolErrors))
	}
	return strings.Join(parts, " · ")
}

func (b *Bundle) handleAskUserChoice(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) {
	action := strings.ToLower(strings.TrimSpace(strArg(args, "action", "ask")))
	waitSec := intArg(args, "wait_sec", 45)
	if waitSec < 3 {
		waitSec = 3
	}
	if waitSec > 55 {
		waitSec = 55
	}

	switch action {
	case "cancel":
		pid := strings.TrimSpace(strArg(args, "prompt_id", ""))
		if pid == "" {
			return nil, errors.New("prompt_id is required for cancel")
		}
		ok, msg := b.AnswerWorkflowChoice(pid, nil, "cancelled by assistant", true)
		return mcp.JSONResult(map[string]any{"ok": ok, "message": msg}), nil

	case "wait":
		pid := strings.TrimSpace(strArg(args, "prompt_id", ""))
		if pid == "" {
			return nil, errors.New("prompt_id is required for wait")
		}
		b.wfUI.mu.Lock()
		p, ok := b.wfUI.choices[pid]
		b.wfUI.mu.Unlock()
		if !ok {
			return nil, fmt.Errorf("prompt not found: %s", pid)
		}
		return b.waitChoicePrompt(ctx, p, time.Duration(waitSec)*time.Second), nil

	case "ask":
		var questions []ChoiceQuestion
		if rawQs, ok := args["questions"].([]any); ok && len(rawQs) > 0 {
			for _, item := range rawQs {
				m, ok := item.(map[string]any)
				if !ok {
					continue
				}
				qText := strings.TrimSpace(strArg(m, "question", ""))
				opts := strSliceArg(m, "options")
				if qText != "" && len(opts) > 0 {
					questions = append(questions, ChoiceQuestion{
						Question:    qText,
						Options:     opts,
						MultiSelect: boolArg(m, "multi_select", false),
					})
				}
			}
		}
		if len(questions) == 0 {
			qText := strings.TrimSpace(strArg(args, "question", ""))
			opts := strSliceArg(args, "options")
			if qText != "" && len(opts) > 0 {
				questions = append(questions, ChoiceQuestion{
					Question:    qText,
					Options:     opts,
					MultiSelect: boolArg(args, "multi_select", false),
				})
			}
		}
		if len(questions) == 0 {
			return nil, errors.New("at least one question with non-empty options is required")
		}

		title := strings.TrimSpace(strArg(args, "title", ""))
		if title == "" {
			title = "请确认你的选择"
		}
		allowCustom := boolArg(args, "allow_custom", true)

		p := &ChoicePrompt{
			ID:          randomUIID("ask"),
			Title:       title,
			Questions:   questions,
			AllowCustom: allowCustom,
			Status:      "pending",
			CreatedAt:   time.Now().Format(time.RFC3339),
			doneCh:      make(chan struct{}),
		}

		b.wfUI.mu.Lock()
		b.wfUI.choices[p.ID] = p
		b.wfUI.choiceOrder = append(b.wfUI.choiceOrder, p.ID)
		// Cap history to 30 prompts
		if len(b.wfUI.choiceOrder) > 30 {
			oldID := b.wfUI.choiceOrder[0]
			b.wfUI.choiceOrder = b.wfUI.choiceOrder[1:]
			if old, ok := b.wfUI.choices[oldID]; ok && old.Status != "pending" {
				delete(b.wfUI.choices, oldID)
			}
		}
		b.wfUI.mu.Unlock()

		b.log.Info("workflow", "Opened interactive user choice card", map[string]any{
			"prompt_id": p.ID,
			"title":     p.Title,
			"questions": len(p.Questions),
		})
		return b.waitChoicePrompt(ctx, p, time.Duration(waitSec)*time.Second), nil

	default:
		return nil, fmt.Errorf("unknown ask_user_choice action: %s", action)
	}
}

func (b *Bundle) waitChoicePrompt(ctx context.Context, p *ChoicePrompt, dur time.Duration) *mcp.ToolResult {
	timer := time.NewTimer(dur)
	defer timer.Stop()
	select {
	case <-p.doneCh:
	case <-timer.C:
	case <-ctx.Done():
	}

	b.wfUI.mu.Lock()
	snap := p.clone()
	status := p.Status
	b.wfUI.mu.Unlock()

	if status == "pending" {
		snap["ok"] = true
		snap["message"] = "The interactive choice card is displayed in the user's Gemini Web / Dashboard UI and still awaiting their click. You may call ask_user_choice(action='wait', prompt_id='" + p.ID + "') once more to keep waiting, or pause politely for their selection."
		return mcp.JSONResult(snap)
	}
	snap["ok"] = true
	return mcp.JSONResult(snap)
}

func strSliceArg(args map[string]any, key string) []string {
	raw, ok := args[key].([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, it := range raw {
		s := strings.TrimSpace(fmt.Sprint(it))
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

// WorkflowSnapshot returns live multi-task progress and pending interactive choices for Admin UI & Gemini Web extension.
func (b *Bundle) WorkflowSnapshot() map[string]any {
	return b.workflowSnapshot("")
}

func (b *Bundle) WorkbenchSnapshot(dir string) map[string]any {
	snap := b.workflowSnapshot(workspaceKey(dir))
	snap["resume"] = b.projectNotes(dir)
	return snap
}

func (b *Bundle) workflowSnapshot(filter string) map[string]any {
	b.wfUI.mu.Lock()
	defer b.wfUI.mu.Unlock()

	type ranked struct {
		state   ProgressState
		updated time.Time
		running bool
	}
	list := make([]ranked, 0, len(b.wfUI.tasks))
	runningCount := 0
	settledCount := 0

	now := time.Now()
	for _, ent := range b.wfUI.tasks {
		if ent == nil || ent.state == nil || !ent.state.Active {
			continue
		}
		// Silence is not evidence of task completion.
		if filter != "" && ent.workspaceKey != filter {
			continue
		}
		if ent.state.Auto && ent.state.Status == "running" && len(ent.pending) == 0 && ent.inFlightTools == 0 && !ent.lastToolDoneTime.IsZero() && now.Sub(ent.lastToolDoneTime) >= 6*time.Second {
			ent.state.Status = "idle"
			if ent.state.ToolErrors > 0 {
				ent.state.Status = "failed"
			}
			ent.state.Focus = ""
			ent.doneTime = ent.lastToolDoneTime
			ent.state.ElapsedMs = ent.lastToolDoneTime.Sub(ent.startedTime).Milliseconds()
			if ent.state.ElapsedMs < 0 {
				ent.state.ElapsedMs = 0
			}
		}
		cp := *ent.state
		cp.Evidence = cp.evidence()
		cp.Steps = append([]ProgressStep(nil), ent.state.Steps...)
		cp.NextStep = truncateHeadRunes(b.guard.RedactOutput(ent.nextStep), 240, "…")
		cp.LastAction = truncateHeadRunes(b.guard.RedactOutput(ent.lastAction), 120, "…")
		cp.LastOutcome = ent.lastResult
		cp.ActiveCount = ent.inFlightTools
		var latest uint64
		for seq, action := range ent.liveActions {
			if seq > latest {
				latest = seq
				cp.ActiveAction = truncateHeadRunes(b.guard.RedactOutput(action), 120, "…")
			}
		}
		if !ent.updatedTime.IsZero() && now.After(ent.updatedTime) {
			cp.SinceUpdateMs = now.Sub(ent.updatedTime).Milliseconds()
		}
		isRun := ent.outstanding()
		if isRun && !ent.startedTime.IsZero() {
			cp.ElapsedMs = time.Since(ent.startedTime).Milliseconds()
		}
		if isRun {
			runningCount++
		} else {
			settledCount++
		}
		list = append(list, ranked{state: cp, updated: ent.updatedTime, running: isRun})
	}

	sort.SliceStable(list, func(i, j int) bool {
		if list[i].running != list[j].running {
			return list[i].running
		}
		return list[i].updated.After(list[j].updated)
	})

	tasks := make([]ProgressState, len(list))
	for i, it := range list {
		tasks[i] = it.state
	}

	var prog any = nil
	if len(tasks) > 0 {
		prog = tasks[0]
	}

	pending := make([]map[string]any, 0)
	for _, id := range b.wfUI.choiceOrder {
		if p, ok := b.wfUI.choices[id]; ok && p.Status == "pending" {
			pending = append(pending, p.clone())
		}
	}
	return map[string]any{
		"progress":       prog,
		"tasks":          tasks,
		"runningCount":   runningCount,
		"doneCount":      settledCount, // legacy field counts non-running cards, including failures
		"settledCount":   settledCount,
		"pendingChoices": pending,
	}
}

// ClearWorkflowProgress hides/resets all active progress checklists.
func (b *Bundle) ClearWorkflowProgress() {
	b.ClearWorkflowProgressTask("", false)
}

// ClearWorkflowProgressTask dismisses a specific taskId, all finished tasks (doneOnly=true), or all tasks.
func (b *Bundle) ClearWorkflowProgressTask(taskID string, doneOnly bool) {
	b.wfUI.mu.Lock()
	defer b.wfUI.mu.Unlock()
	taskID = strings.TrimSpace(taskID)
	for id, ent := range b.wfUI.tasks {
		if taskID != "" && taskID != id {
			continue
		}
		if doneOnly && ent.outstanding() {
			continue
		}
		if err := b.saveNoteLocked(ent, true); err != nil {
			b.log.Warn("workflow", "Could not remove task summary", nil)
		}
		delete(b.wfUI.tasks, id)
	}
}

// AnswerWorkflowChoice resolves a pending interactive choice card from the UI/extension.
func (b *Bundle) AnswerWorkflowChoice(id string, answers []ChoiceAnswer, note string, cancelled bool) (bool, string) {
	b.wfUI.mu.Lock()
	p, ok := b.wfUI.choices[id]
	if !ok {
		b.wfUI.mu.Unlock()
		return false, "choice prompt not found"
	}
	if p.Status != "pending" {
		b.wfUI.mu.Unlock()
		return true, "already resolved"
	}
	if cancelled {
		p.Status = "cancelled"
	} else {
		p.Status = "answered"
		p.Answers = answers
	}
	p.Note = strings.TrimSpace(note)
	p.AnsweredAt = time.Now().Format(time.RFC3339)
	b.wfUI.mu.Unlock()

	p.closeDone()
	b.log.Info("workflow", "Resolved interactive user choice card", map[string]any{
		"prompt_id": id,
		"status":    p.Status,
	})
	return true, p.Status
}

// AnswerWorkflowChoiceJSON decodes answers JSON from HTTP handlers cleanly without cross-package type coupling.
func (b *Bundle) AnswerWorkflowChoiceJSON(id string, rawAnswers []byte, note string, cancelled bool) (bool, string) {
	var parsed []ChoiceAnswer
	if len(rawAnswers) > 0 {
		_ = json.Unmarshal(rawAnswers, &parsed)
	}
	return b.AnswerWorkflowChoice(id, parsed, note, cancelled)
}
