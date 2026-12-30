package tools

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/metrics"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"gemini-mcp-hub/internal/mcp"
)

type shellJob struct {
	id            string
	label         string
	cwd           string
	pid           int
	status        string // running, done, failed, timed_out, killed
	exitCode      int
	startedAt     time.Time
	finishedAt    time.Time
	cleanupFn     func()
	verifyJob     bool
	checkOutput   bool
	checkProblem  map[string]any
	rolledBack    bool
	rollbackError string

	mu     sync.Mutex
	stdout bytes.Buffer
	stderr bytes.Buffer
	doneCh chan struct{}
}

func (j *shellJob) kill() {
	j.mu.Lock()
	st := j.status
	pid := j.pid
	if st == "running" {
		j.status = "killed"
		j.finishedAt = time.Now()
	}
	j.mu.Unlock()
	if st == "running" && pid > 0 {
		killTree(pid)
	}
}

func (j *shellJob) snapshot() map[string]any {
	j.mu.Lock()
	defer j.mu.Unlock()
	out := truncateTailRunes(j.stdout.String(), 16000, "...(truncated)\n")
	errStr := truncateTailRunes(j.stderr.String(), 8000, "...(truncated)\n")
	dur := time.Since(j.startedAt).Milliseconds()
	if !j.finishedAt.IsZero() {
		dur = j.finishedAt.Sub(j.startedAt).Milliseconds()
	}
	m := map[string]any{
		"ok":         j.status == "done",
		"job_id":     j.id,
		"label":      j.label,
		"status":     j.status,
		"exitCode":   j.exitCode,
		"durationMs": dur,
		"cwd":        j.cwd,
		"stdout":     out,
		"stderr":     errStr,
	}
	if j.verifyJob {
		m["verified"] = j.status == "done" && j.exitCode == 0
		m["rolledBack"] = j.rolledBack
		if j.rollbackError != "" {
			m["rollbackError"] = j.rollbackError
		}
	}
	if j.status == "running" {
		delete(m, "exitCode")
		delete(m, "ok")
		m["next_call"] = pollJob(j.id)
		m["hint"] = "Job is still running. The result is unknown. Call job_status(job_id, wait_sec=20) to wait for completion."
	}
	if j.status == "failed" || j.status == "timed_out" {
		m["hint"] = "Inspect stderr and exitCode, check partial output, correct the cause and rerun only the failed operation. Check rolledBack before editing again."
	}
	if j.checkOutput {
		m["check"] = "expected_json"
		if j.status != "running" {
			m["output_matches"] = j.status == "done"
		}
		if j.checkProblem != nil {
			m["difference"] = j.checkProblem
			m["hint"] = "Output check failed despite exit 0. Print one JSON value, send logs to stderr. Inspect difference, fix the code and retest the same cases with unchanged expected_json."
		}
	}
	return m
}

type termSession struct {
	id       string
	shell    string
	cwd      string
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	mu       sync.Mutex
	lines    chan string
	closed   bool
	created  time.Time
	lastUsed time.Time
}

func (ts *termSession) close() {
	ts.mu.Lock()
	defer ts.mu.Unlock()
	if ts.closed {
		return
	}
	ts.closed = true
	if ts.stdin != nil {
		_ = ts.stdin.Close()
	}
	if ts.cmd != nil && ts.cmd.Process != nil {
		killTree(ts.cmd.Process.Pid)
	}
}

func (b *Bundle) registerExecTools(s *mcp.Server) {
	s.Register(&mcp.ToolDef{
		Name:        "run_shell",
		Description: "Run a shell command in the workspace. Use run_script for inline Python or JS. For a running result poll job_status with the same job_id; do not start the command again.",
		InputSchema: schemaObj(map[string]any{
			"command":     schemaStr("Command or script to execute"),
			"shell":       schemaChoice("Default PowerShell.", "powershell", "cmd"),
			"cwd":         schemaStr("Working directory (defaults to workspace)"),
			"wait_sec":    schemaInt("Seconds to wait synchronously before auto-backgrounding (default 25, max 45; set 0 for immediate background)"),
			"timeout_sec": schemaInt("Hard total timeout in seconds (default 300, max 1800)"),
			"confirm":     schemaBool("Set true ONLY after explicit user approval when a destructive command returns [needs_confirmation]"),
		}, []string{"command"}),
		Annotations: writeAnnot("Run shell command (auto-backgrounding)"),
		Handler:     b.handleRunShell,
	})

	s.Register(&mcp.ToolDef{
		Name:        "job_status",
		Description: "Check, wait for, list, or kill silent background jobs started by run_shell / run_script. Actions: status (default, with optional wait_sec up to 35s), list, kill.",
		InputSchema: schemaObj(map[string]any{
			"action":   schemaChoice("Default status. Use list to recover a missing job ID.", "status", "list", "kill"),
			"job_id":   schemaStr("Job ID returned by run_shell / run_script"),
			"wait_sec": schemaInt("Seconds to wait for job completion before returning (default 20, max 35)"),
		}, nil),
		Annotations: readOnlyAnnot("Check or wait for background shell/script job"),
		Handler:     b.handleJobStatus,
	})

	s.Register(&mcp.ToolDef{
		Name:        "terminal_session",
		Description: "Manage persistent stateful UTF-8 PowerShell sessions that preserve directory and variables across turns. Actions: start, exec, list, close.",
		InputSchema: schemaObj(map[string]any{
			"action":      schemaChoice("Terminal operation.", "start", "exec", "list", "close"),
			"session_id":  schemaStr("Session ID (for exec/close)"),
			"command":     schemaStr("Command to run inside session (for exec)"),
			"cwd":         schemaStr("Initial working directory (for start)"),
			"timeout_sec": schemaInt("Timeout in seconds for exec (default 60)"),
			"confirm":     schemaBool("Set true ONLY after explicit user approval when a destructive command returns [needs_confirmation]"),
		}, []string{"action"}),
		Annotations: writeAnnot("Persistent terminal session"),
		Handler:     b.handleTerminalSession,
	})

	s.Register(&mcp.ToolDef{
		Name:        "run_script",
		Description: "Use first for small Python or Node.js tests. Set expected_json to catch wrong output even on exit 0. Poll running jobs via job_status.",
		InputSchema: schemaObj(map[string]any{
			"runtime":       schemaChoice("Script runtime", "python", "node", "py", "js", "javascript"),
			"code":          schemaStr("Script source code to execute"),
			"expected_json": schemaStr("Optional expected stdout as JSON text, e.g. [[3,1,2],[]]. Print one JSON value (64 KiB max). Array order and number spelling matter."),
			"cwd":           schemaStr("Working directory (defaults to workspace)"),
			"wait_sec":      schemaInt("Seconds to wait synchronously before auto-backgrounding (default 25, max 45; 0 = immediate background)"),
			"timeout_sec":   schemaInt("Hard total timeout in seconds (default 300, max 1800)"),
			"confirm":       schemaBool("Set true ONLY after explicit user approval when a destructive script returns [needs_confirmation]"),
		}, []string{"runtime", "code"}),
		Annotations: writeAnnot("Run Python or Node.js script (auto-backgrounding)"),
		Handler:     b.handleRunScript,
	})

	s.Register(&mcp.ToolDef{
		Name:        "system_inspect",
		Description: "Fast local system inspection: OS, CPU, RAM, disks, toolchains (node/python/git/go/agy), and listening TCP ports.",
		InputSchema: schemaObj(map[string]any{
			"include_ports": schemaBool("Include listening TCP ports (default true)"),
		}, nil),
		Annotations: readOnlyAnnot("Inspect local PC system & toolchains"),
		Handler:     b.handleSystemInspect,
	})

	s.Register(&mcp.ToolDef{
		Name:        "manage_process",
		Description: "List processes/ports (with optional port/filter), start a detached background or visible GUI process (with optional show_window, log_file capture, and wait_port readiness/crash check), or kill a process tree by PID.",
		InputSchema: schemaObj(map[string]any{
			"action":  schemaChoice("Process operation.", "list", "ports", "start", "kill"),
			"filter":  schemaStr("Substring filter for process name (list) or address/port/pid (ports)"),
			"port":    schemaInt("Exact TCP port number filter (for ports)"),
			"pid":     schemaInt("Process ID to kill (for kill)"),
			"command": schemaStr("Executable name or path ONLY, e.g. python.exe. Put -m and each subsequent argument in args."),
			"args": map[string]any{
				"type":        "array",
				"description": "For start, one string per argument. Example: [\"-m\",\"http.server\",\"8000\",\"--bind\",\"127.0.0.1\"].",
				"items":       map[string]any{"type": "string"},
			},
			"cwd":         schemaStr("Working directory (for start)"),
			"show_window": schemaBool("Default false. Prefer sandbox_desktop for a GUI; do not use true when foreground input is locked."),
			"log_file":    schemaStr("For start: optional file path to capture combined stdout/stderr logs"),
			"wait_port":   schemaInt("For start: optional local TCP port to wait for readiness (detects immediate startup crashes too)"),
			"wait_ms":     schemaInt("For start: max milliseconds to wait for wait_port or early crash check (default 5000 when wait_port > 0, max 15000)"),
			"confirm":     schemaBool("Set true ONLY after explicit user approval when a destructive start command returns [needs_confirmation]"),
		}, []string{"action"}),
		Annotations: writeAnnot("Manage local processes"),
		Handler:     b.handleManageProcess,
	})
}

func encodePSUTF16LE(script string) string {
	wrapped := "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$OutputEncoding=[System.Text.UTF8Encoding]::new($false);chcp 65001 >$null;\n" + script
	u16 := utf16.Encode([]rune(wrapped))
	buf := make([]byte, len(u16)*2)
	for i, v := range u16 {
		binary.LittleEndian.PutUint16(buf[i*2:], v)
	}
	return base64.StdEncoding.EncodeToString(buf)
}

func killTree(pid int) {
	if pid <= 0 || pid == os.Getpid() {
		return
	}
	k := exec.Command("taskkill.exe", "/PID", strconv.Itoa(pid), "/T", "/F")
	hideWindow(k)
	_ = k.Run()
}

func (b *Bundle) startManagedJob(ctx context.Context, cmd *exec.Cmd, label, cwd string, waitSec, timeoutSec int, cleanupFn func(), checkOutput bool, finalize func(*shellJob)) (*mcp.ToolResult, error) {
	if waitSec < 0 {
		waitSec = 0
	}
	if waitSec > 45 {
		waitSec = 45
	}
	if timeoutSec <= 0 {
		timeoutSec = 300
	} else if timeoutSec < 5 {
		timeoutSec = 5
	}
	if timeoutSec > 1800 {
		timeoutSec = 1800
	}

	id := fmt.Sprintf("job-%s-%04d", time.Now().Format("150405"), nextUniqueSeq()%10000)
	job := &shellJob{
		id:          id,
		label:       label,
		cwd:         cwd,
		status:      "running",
		startedAt:   time.Now(),
		cleanupFn:   cleanupFn,
		verifyJob:   finalize != nil && !checkOutput,
		checkOutput: checkOutput,
		doneCh:      make(chan struct{}),
	}
	cmd.Stdout = &lockedWriter{mu: &job.mu, buf: &job.stdout}
	cmd.Stderr = &lockedWriter{mu: &job.mu, buf: &job.stderr}

	if err := cmd.Start(); err != nil {
		if cleanupFn != nil {
			cleanupFn()
		}
		return nil, err
	}
	job.pid = cmd.Process.Pid

	b.jobMu.Lock()
	b.jobs[id] = job
	b.pruneOldJobsLocked()
	b.jobMu.Unlock()

	go func() {
		defer close(job.doneCh)
		defer func() {
			if job.cleanupFn != nil {
				job.cleanupFn()
			}
		}()

		waitDone := make(chan error, 1)
		go func() { waitDone <- cmd.Wait() }()

		timer := time.NewTimer(time.Duration(timeoutSec) * time.Second)
		defer timer.Stop()

		var runErr error
		timedOut := false
		select {
		case runErr = <-waitDone:
		case <-timer.C:
			timedOut = true
			killTree(job.pid)
			runErr = <-waitDone
		}

		job.mu.Lock()
		defer job.mu.Unlock()
		if finalize != nil {
			defer finalize(job)
		}
		if job.status == "killed" {
			return
		}
		job.finishedAt = time.Now()
		if timedOut {
			job.status = "timed_out"
			job.exitCode = -1
			return
		}
		if runErr != nil {
			if ee, ok := runErr.(*exec.ExitError); ok {
				job.exitCode = ee.ExitCode()
			} else {
				job.exitCode = -1
			}
			job.status = "failed"
		} else {
			job.exitCode = 0
			job.status = "done"
		}
	}()

	if waitSec > 0 {
		select {
		case <-job.doneCh:
		case <-time.After(time.Duration(waitSec) * time.Second):
		case <-ctx.Done():
		}
	}

	snap := job.snapshot()
	if snap["status"] == "running" {
		b.log.Info("job", "Command auto-backgrounded to avoid cloud timeout", map[string]any{"job_id": id, "label": label})
	}
	return jobResult(snap), nil
}

func pollJob(id string) map[string]any {
	return map[string]any{"tool": "job_status", "arguments": map[string]any{"job_id": id, "wait_sec": 20}}
}

func jobResult(snap map[string]any) *mcp.ToolResult {
	result := mcp.JSONResult(snap)
	result.VerificationPassed = snap["verified"] == true
	result.ScriptChecked = snap["output_matches"] == true
	return result
}

func (b *Bundle) pruneOldJobsLocked() {
	if len(b.jobs) <= 30 {
		return
	}
	type pair struct {
		id string
		ts time.Time
	}
	var finished []pair
	for id, j := range b.jobs {
		j.mu.Lock()
		st, fin := j.status, j.finishedAt
		j.mu.Unlock()
		if st != "running" {
			finished = append(finished, pair{id: id, ts: fin})
		}
	}
	sort.Slice(finished, func(i, j int) bool { return finished[i].ts.Before(finished[j].ts) })
	for len(b.jobs) > 30 && len(finished) > 0 {
		delete(b.jobs, finished[0].id)
		finished = finished[1:]
	}
}

func (b *Bundle) handleJobStatus(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) {
	action := strings.ToLower(strArg(args, "action", "status"))
	switch action {
	case "list":
		b.jobMu.Lock()
		var list []map[string]any
		for _, j := range b.jobs {
			list = append(list, j.snapshot())
		}
		b.jobMu.Unlock()
		return mcp.JSONResult(map[string]any{"count": len(list), "jobs": list}), nil

	case "kill":
		if b.cfgMgr.Get().ReadOnlyMode || b.cfgMgr.Get().DisableShell {
			return nil, errors.New("job kill disabled by security policy")
		}
		id := strArg(args, "job_id", "")
		b.jobMu.Lock()
		job, ok := b.jobs[id]
		b.jobMu.Unlock()
		if !ok {
			return nil, fmt.Errorf("job not found: %s", id)
		}
		job.kill()
		return jobResult(job.snapshot()), nil

	case "status":
		id := strArg(args, "job_id", "")
		b.jobMu.Lock()
		job, ok := b.jobs[id]
		b.jobMu.Unlock()
		if !ok {
			return nil, fmt.Errorf("job not found: %s", id)
		}
		waitSec := intArg(args, "wait_sec", 20)
		if waitSec < 0 {
			waitSec = 0
		}
		if waitSec > 35 {
			waitSec = 35
		}
		if waitSec > 0 {
			select {
			case <-job.doneCh:
			case <-time.After(time.Duration(waitSec) * time.Second):
			case <-ctx.Done():
			}
		}
		return jobResult(job.snapshot()), nil

	default:
		return nil, fmt.Errorf("unknown job_status action: %s", action)
	}
}

func (b *Bundle) handleRunShell(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) {
	return b.runShell(ctx, args, nil)
}

func (b *Bundle) runShell(ctx context.Context, args map[string]any, finalize func(*shellJob)) (*mcp.ToolResult, error) {
	cfg := b.cfgMgr.Get()
	if cfg.ReadOnlyMode || cfg.DisableShell {
		return nil, errors.New("shell execution is disabled by server security policy")
	}
	command := strArg(args, "command", "")
	if strings.TrimSpace(command) == "" {
		return nil, errors.New("command is required")
	}
	if err := b.confirmDangerousCommand("run_shell", command, args); err != nil {
		return nil, err
	}
	cwd, err := b.guard.ResolvePathContext(ctx, strArg(args, "cwd", cfg.Workspace(ctx)), false)
	if err != nil {
		return nil, err
	}
	waitSec := intArg(args, "wait_sec", 25)
	timeoutSec := intArg(args, "timeout_sec", 300)
	shell := strings.ToLower(strArg(args, "shell", "powershell"))

	var cmd *exec.Cmd
	if shell == "cmd" {
		cmd = exec.Command("cmd.exe", "/C", "chcp 65001 >nul && "+command)
	} else {
		enc := encodePSUTF16LE(command)
		cmd = exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", enc)
	}
	cmd.Dir = cwd
	cmd.Env = append(cmd.Environ(), "PYTHONUTF8=1", "PYTHONIOENCODING=utf-8", "LC_ALL=C.UTF-8")
	hideWindow(cmd)

	label := truncateHeadRunes(command, 60, "...")
	return b.startManagedJob(ctx, cmd, label, cwd, waitSec, timeoutSec, nil, false, finalize)
}

func (b *Bundle) handleTerminalSession(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) {
	cfg := b.cfgMgr.Get()
	if cfg.ReadOnlyMode || cfg.DisableShell {
		return nil, errors.New("terminal_session is disabled by server security policy")
	}
	action := strings.ToLower(strArg(args, "action", ""))
	switch action {
	case "list":
		b.termMu.Lock()
		var list []map[string]any
		for _, s := range b.sessions {
			list = append(list, map[string]any{
				"id":       s.id,
				"shell":    s.shell,
				"cwd":      s.cwd,
				"created":  s.created.Format(time.RFC3339),
				"lastUsed": s.lastUsed.Format(time.RFC3339),
			})
		}
		b.termMu.Unlock()
		return mcp.JSONResult(map[string]any{"sessions": list}), nil

	case "close":
		id := strArg(args, "session_id", "")
		b.termMu.Lock()
		sess, ok := b.sessions[id]
		if ok {
			delete(b.sessions, id)
		}
		b.termMu.Unlock()
		if !ok {
			return nil, fmt.Errorf("session not found: %s", id)
		}
		sess.close()
		return mcp.JSONResult(map[string]any{"ok": true, "closed": id}), nil

	case "start":
		cwd, err := b.guard.ResolvePathContext(ctx, strArg(args, "cwd", cfg.Workspace(ctx)), false)
		if err != nil {
			return nil, err
		}
		cmd := exec.Command("powershell.exe", "-NoLogo", "-NoProfile", "-NoExit", "-ExecutionPolicy", "Bypass", "-Command", "-")
		cmd.Dir = cwd
		hideWindow(cmd)
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return nil, err
		}
		pr, pw := io.Pipe()
		cmd.Stdout = pw
		cmd.Stderr = pw
		if err := cmd.Start(); err != nil {
			return nil, err
		}

		id := fmt.Sprintf("term-%s-%04d", time.Now().Format("150405"), nextUniqueSeq()%10000)
		sess := &termSession{
			id:       id,
			shell:    "powershell",
			cwd:      cwd,
			cmd:      cmd,
			stdin:    stdin,
			lines:    make(chan string, 1024),
			created:  time.Now(),
			lastUsed: time.Now(),
		}
		go func() {
			_ = cmd.Wait()
			_ = pw.Close()
		}()
		go func() {
			sc := bufio.NewScanner(pr)
			sc.Buffer(make([]byte, 32*1024), 1024*1024)
			for sc.Scan() {
				select {
				case sess.lines <- sc.Text():
				default:
				}
			}
			close(sess.lines)
		}()

		// Configure UTF-8 inside persistent shell
		_, _ = io.WriteString(stdin, "[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$OutputEncoding=[System.Text.UTF8Encoding]::new($false);chcp 65001 >$null\n")

		b.termMu.Lock()
		b.sessions[id] = sess
		b.termMu.Unlock()
		return mcp.JSONResult(map[string]any{"ok": true, "session_id": id, "cwd": cwd}), nil

	case "exec":
		id := strArg(args, "session_id", "")
		command := strArg(args, "command", "")
		if command == "" {
			return nil, errors.New("command is required")
		}
		timeout := intArg(args, "timeout_sec", 60)
		if timeout < 1 || timeout > 300 {
			timeout = 60
		}

		if err := b.confirmDangerousCommand("terminal_session", command, args); err != nil {
			return nil, err
		}

		b.termMu.Lock()
		sess, ok := b.sessions[id]
		b.termMu.Unlock()
		if !ok {
			return nil, fmt.Errorf("session not found: %s (call action='start' first)", id)
		}

		sess.mu.Lock()
		defer sess.mu.Unlock()
		if sess.closed {
			return nil, errors.New("session is closed")
		}
		sess.lastUsed = time.Now()

		// Drain any leftover lines
	drainLoop:
		for {
			select {
			case <-sess.lines:
			default:
				break drainLoop
			}
		}

		sentinel := fmt.Sprintf("__MCP_END_%d_%d__", time.Now().UnixNano(), nextUniqueSeq())
		payload := fmt.Sprintf("%s\nWrite-Output '%s'\n", command, sentinel)
		if _, err := io.WriteString(sess.stdin, payload); err != nil {
			return nil, err
		}

		timer := time.NewTimer(time.Duration(timeout) * time.Second)
		defer timer.Stop()

		var out []string
		timedOut := false
	readLoop:
		for {
			select {
			case line, open := <-sess.lines:
				if !open {
					break readLoop
				}
				if strings.TrimSpace(line) == sentinel {
					break readLoop
				}
				out = append(out, line)
			case <-timer.C:
				timedOut = true
				break readLoop
			case <-ctx.Done():
				timedOut = true
				break readLoop
			}
		}
		return mcp.JSONResult(map[string]any{
			"ok":       !timedOut,
			"timedOut": timedOut,
			"output":   strings.Join(out, "\n"),
		}), nil

	default:
		return nil, fmt.Errorf("unknown terminal_session action: %s", action)
	}
}

func (b *Bundle) handleRunScript(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) {
	cfg := b.cfgMgr.Get()
	if cfg.ReadOnlyMode || cfg.DisableShell {
		return nil, errors.New("script execution is disabled by server security policy")
	}
	rt := strings.ToLower(strArg(args, "runtime", ""))
	code := strArg(args, "code", "")
	if code == "" {
		return nil, errors.New("code is required")
	}
	if err := b.confirmDangerousCommand("run_script", code, args); err != nil {
		return nil, err
	}
	cwd, err := b.guard.ResolvePathContext(ctx, strArg(args, "cwd", cfg.Workspace(ctx)), false)
	if err != nil {
		return nil, err
	}

	var bin string
	var ext string
	switch rt {
	case "python", "py":
		bin = "python"
		ext = ".py"
	case "node", "js", "javascript":
		bin = "node"
		ext = ".mjs"
	default:
		return nil, fmt.Errorf("unsupported runtime %q (use 'python' or 'node')", rt)
	}

	check, err := scriptVerifier(args)
	if err != nil {
		return nil, err
	}
	tmpFile, err := os.CreateTemp("", "mcp-script-*"+ext)
	if err != nil {
		return nil, err
	}
	tmpPath := tmpFile.Name()
	_, err = tmpFile.WriteString(code)
	closeErr := tmpFile.Close()
	if err != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		return nil, errors.Join(err, closeErr)
	}

	waitSec := intArg(args, "wait_sec", 25)
	timeoutSec := intArg(args, "timeout_sec", 300)

	cmd := exec.Command(bin, tmpPath)
	cmd.Dir = cwd
	cmd.Env = append(cmd.Environ(), "PYTHONIOENCODING=utf-8", "PYTHONUTF8=1")
	hideWindow(cmd)

	return b.startManagedJob(ctx, cmd, rt+" script", cwd, waitSec, timeoutSec, func() {
		_ = os.Remove(tmpPath)
	}, check != nil, check)
}

var (
	toolchainCacheMu sync.Mutex
	toolchainCacheAt time.Time
	toolchainCache   map[string]string
)

func cachedToolchains() map[string]string {
	toolchainCacheMu.Lock()
	defer toolchainCacheMu.Unlock()
	if toolchainCache != nil && time.Since(toolchainCacheAt) < 60*time.Second {
		cp := make(map[string]string, len(toolchainCache))
		for k, v := range toolchainCache {
			cp[k] = v
		}
		return cp
	}
	found := make(map[string]string, 7)
	for _, name := range []string{"node", "npm", "python", "git", "go", "dotnet", "gcc"} {
		if p, err := exec.LookPath(name); err == nil {
			found[name] = p
		}
	}
	toolchainCache = found
	toolchainCacheAt = time.Now()
	cp := make(map[string]string, len(found))
	for k, v := range found {
		cp[k] = v
	}
	return cp
}

func readHeapAllocMB() float64 {
	samples := [1]metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
	metrics.Read(samples[:])
	if samples[0].Value.Kind() == metrics.KindUint64 {
		return float64(samples[0].Value.Uint64()) / (1024 * 1024)
	}
	return 0
}

func (b *Bundle) handleSystemInspect(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) {
	allocMB := readHeapAllocMB()

	toolchains := cachedToolchains()
	if cfg := b.cfgMgr.Get(); cfg.AllowExternalAI {
		agy := cfg.AgyPath
		if _, err := os.Stat(agy); err == nil {
			toolchains["agy"] = agy
		}
	}

	cfg := b.cfgMgr.Get()
	hostname, _ := os.Hostname()
	res := map[string]any{
		"activeWorkspace": cfg.Workspace(ctx),
		"workspaceLocked": cfg.WorkspaceLock,
		"workspaceRule":   "IMPORTANT: Create and edit all files for the current project inside activeWorkspace (or pass relative paths) unless the user explicitly specifies another directory.",
		"hostname":        hostname,
		"os":              runtime.GOOS,
		"arch":            runtime.GOARCH,
		"numCPU":          runtime.NumCPU(),
		"hubPID":          os.Getpid(),
		"hubMemMB":        fmt.Sprintf("%.1f", allocMB),
		"goroutines":      runtime.NumGoroutine(),
		"toolchains":      toolchains,
		"disks":           listWindowsDisks(),
	}

	if boolArg(args, "include_ports", true) {
		res["listeningPorts"] = listListeningPorts(ctx, 0, "")
	}
	return mcp.JSONResult(res), nil
}

func listListeningPorts(ctx context.Context, portFilter int, textFilter string) []map[string]any {
	tctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(tctx, "netstat.exe", "-ano", "-p", "TCP")
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	portSuffix := ""
	if portFilter > 0 {
		portSuffix = fmt.Sprintf(":%d", portFilter)
	}
	needle := strings.ToLower(strings.TrimSpace(textFilter))
	seen := map[string]bool{}
	ports := make([]map[string]any, 0)
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || fields[3] != "LISTENING" {
			continue
		}
		addr := fields[1]
		pid := fields[4]
		if portSuffix != "" && !strings.HasSuffix(addr, portSuffix) {
			continue
		}
		if needle != "" && !strings.Contains(strings.ToLower(addr), needle) && !strings.Contains(strings.ToLower(pid), needle) {
			continue
		}
		key := addr + "|" + pid
		if seen[key] {
			continue
		}
		seen[key] = true
		ports = append(ports, map[string]any{"address": addr, "pid": pid})
		if len(ports) >= 120 {
			break
		}
	}
	return ports
}

func (b *Bundle) handleManageProcess(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) {
	action := strings.ToLower(strArg(args, "action", ""))
	switch action {
	case "ports":
		portFilter := intArg(args, "port", 0)
		textFilter := strArg(args, "filter", "")
		ports := listListeningPorts(ctx, portFilter, textFilter)
		return mcp.JSONResult(map[string]any{"count": len(ports), "ports": ports}), nil

	case "list":
		filter := strings.ToLower(strings.TrimSpace(strArg(args, "filter", "")))
		tctx, cancel := context.WithTimeout(ctx, 8*time.Second)
		defer cancel()
		cmd := exec.CommandContext(tctx, "tasklist.exe", "/FO", "CSV", "/NH")
		hideWindow(cmd)
		out, err := cmd.Output()
		if err != nil {
			return nil, err
		}
		var rows []map[string]string
		for _, line := range strings.Split(string(out), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			parts := strings.Split(strings.Trim(line, `"`), `","`)
			if len(parts) < 5 {
				continue
			}
			if filter != "" && !strings.Contains(strings.ToLower(parts[0]), filter) {
				continue
			}
			rows = append(rows, map[string]string{"name": parts[0], "pid": parts[1], "mem": parts[4]})
			if len(rows) >= 100 {
				break
			}
		}
		return mcp.JSONResult(map[string]any{"count": len(rows), "processes": rows}), nil

	case "kill":
		if b.cfgMgr.Get().ReadOnlyMode || b.cfgMgr.Get().DisableShell {
			return nil, errors.New("process kill disabled by security policy")
		}
		pid := intArg(args, "pid", 0)
		if pid <= 0 {
			return nil, errors.New("valid pid is required")
		}
		if pid == os.Getpid() {
			return nil, errors.New("refusing to kill self (hub process)")
		}
		killTree(pid)
		return mcp.JSONResult(map[string]any{"ok": true, "killedPid": pid}), nil

	case "start":
		cfg := b.cfgMgr.Get()
		if cfg.ReadOnlyMode || cfg.DisableShell {
			return nil, errors.New("process start disabled by security policy")
		}
		bin := strings.TrimSpace(strArg(args, "command", ""))
		if bin == "" {
			return nil, errors.New("command is required")
		}
		// Validate the executable before creating a log or launching anything.
		if strings.ContainsAny(bin, " \t") {
			if _, err := exec.LookPath(bin); err != nil {
				return nil, errors.New("unresolved executable with spaces: provide a valid full path or put command arguments in args")
			}
		}
		cwd, err := b.guard.ResolvePathContext(ctx, strArg(args, "cwd", cfg.Workspace(ctx)), false)
		if err != nil {
			return nil, err
		}
		var cargs []string
		switch raw := args["args"].(type) {
		case []any:
			for _, a := range raw {
				arg, ok := a.(string)
				if !ok {
					return nil, errors.New("args must be an array of strings")
				}
				cargs = append(cargs, arg)
			}
		case []string:
			cargs = raw
		case nil:
		default:
			return nil, errors.New("args must be an array of strings")
		}
		showWin := boolArg(args, "show_window", false)
		if showWin && !cfg.AllowForegroundInput {
			return nil, errors.New("show_window=true on the user's foreground desktop is blocked by Zero-Interference Protection (allowForegroundInput=false). Use sandbox_desktop(action='launch') to run GUI apps invisibly inside WinSta0\\GeminiSandbox instead!")
		}
		if err := b.confirmDangerousCommand("manage_process", strings.TrimSpace(bin+" "+strings.Join(cargs, " ")), args); err != nil {
			return nil, err
		}
		logFileRaw := strings.TrimSpace(strArg(args, "log_file", ""))
		waitPort := intArg(args, "wait_port", 0)
		waitMs := intArg(args, "wait_ms", 0)
		if waitPort > 0 && waitMs <= 0 {
			waitMs = 5000
		}
		if waitMs > 15000 {
			waitMs = 15000
		}

		var resolvedLog string
		var lf *os.File
		if logFileRaw != "" {
			resolvedLog, err = b.guard.ResolvePathContext(ctx, logFileRaw, true)
			if err != nil {
				return nil, err
			}
			if err := os.MkdirAll(filepath.Dir(resolvedLog), 0o755); err != nil {
				return nil, err
			}
			lf, err = os.Create(resolvedLog)
			if err != nil {
				return nil, err
			}
		}

		cmd := exec.Command(bin, cargs...)
		cmd.Dir = cwd
		cmd.Env = append(cmd.Environ(), "PYTHONUTF8=1", "PYTHONIOENCODING=utf-8")
		if !showWin {
			hideWindow(cmd)
		}
		if lf != nil {
			cmd.Stdout = lf
			cmd.Stderr = lf
		}

		if err := cmd.Start(); err != nil {
			if lf != nil {
				_ = lf.Close()
			}
			return nil, err
		}
		pid := cmd.Process.Pid
		exitCh := make(chan error, 1)
		go func() {
			werr := cmd.Wait()
			if lf != nil {
				_ = lf.Close()
			}
			exitCh <- werr
		}()

		res := map[string]any{
			"ok":          true,
			"pid":         pid,
			"command":     filepath.Base(bin),
			"show_window": showWin,
		}
		if resolvedLog != "" {
			res["log_file"] = resolvedLog
		}

		if waitPort > 0 || waitMs > 0 {
			deadline := time.Now().Add(time.Duration(waitMs) * time.Millisecond)
			portReady := false
			exitedEarly := false
			exitCode := 0
			for {
				select {
				case werr := <-exitCh:
					exitedEarly = true
					if werr != nil {
						if ee, ok := werr.(*exec.ExitError); ok {
							exitCode = ee.ExitCode()
						} else {
							exitCode = -1
						}
					}
				default:
				}
				if exitedEarly {
					break
				}
				if waitPort > 0 {
					if conn, derr := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", waitPort), 150*time.Millisecond); derr == nil {
						_ = conn.Close()
						portReady = true
						break
					}
				}
				if time.Now().After(deadline) {
					break
				}
				time.Sleep(120 * time.Millisecond)
			}
			if waitPort > 0 {
				res["wait_port"] = waitPort
				res["port_ready"] = portReady
				if !portReady {
					res["ok"] = false
				}
			}
			if exitedEarly {
				res["exited_early"] = true
				res["exit_code"] = exitCode
				if exitCode != 0 || (waitPort > 0 && !portReady) {
					res["ok"] = false
				}
			}
			if resolvedLog != "" {
				if data, rerr := os.ReadFile(resolvedLog); rerr == nil && len(data) > 0 {
					res["log_preview"] = truncateTailRunes(string(data), 2000, "...(truncated)\n")
				}
			}
		}
		return mcp.JSONResult(res), nil

	default:
		return nil, fmt.Errorf("unknown manage_process action: %s", action)
	}
}
