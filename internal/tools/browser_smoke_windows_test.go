package tools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"gemini-mcp-hub/internal/mcp"
	"gemini-mcp-hub/internal/media"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"gemini-mcp-hub/internal/config"
)

// Optional end-to-end check using only a throwaway browser profile and inline HTML.
func TestIsolatedBrowserChecks(t *testing.T) {
	if os.Getenv("HUB_BROWSER_TEST") != "1" {
		t.Skip("set HUB_BROWSER_TEST=1 for the isolated Chromium fixture")
	}
	bin := findChromiumBinary()
	if bin == "" {
		t.Fatal("Chromium not installed")
	}
	b, _ := reliabilityHub(t)
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "--user-data-dir="+dir, "--remote-debugging-port=0", "--headless=new", "--no-first-run", "--disable-background-networking", "--no-default-browser-check", "--disable-extensions", "about:blank")
	hideWindow(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var base string
	defer func() { cancel(); _ = cmd.Wait() }()
	ready := false
	for i := 0; i < 120; i++ {
		buf, err := os.ReadFile(filepath.Join(dir, "DevToolsActivePort"))
		if err == nil && len(buf) > 0 {
			base = "http://127.0.0.1:" + strings.TrimSpace(strings.Split(string(buf), "\n")[0])
			if tabs, err := b.tryFetchCDPTabsOnce(ctx, base); err == nil && len(tabs) > 0 {
				ready = true
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !ready {
		t.Fatal("test browser not ready")
	}
	if err := b.cfgMgr.Update(func(c *config.Config) { c.ChromeDebugURL = base }); err != nil {
		t.Fatal(err)
	}
	defer b.closeDebugBrowser(ctx)
	run := func(fail bool, steps ...any) map[string]any {
		t.Helper()
		if tabs, err := b.tryFetchCDPTabsOnce(ctx, base); err != nil || len(tabs) != 1 {
			t.Fatal("expected isolated page", err)
		}
		res := b.server.CallToolInternal(ctx, "browser_control", map[string]any{"action": "steps", "steps": steps})
		if res.IsError != fail {
			t.Fatalf("expected failed=%t, got %s", fail, res.Content[0].Text)
		}
		var payload map[string]any
		if err := json.Unmarshal([]byte(res.Content[0].Text), &payload); err != nil {
			t.Fatal(res.Content[0].Text)
		}
		return payload
	}
	nav := func(content string) map[string]any {
		return map[string]any{"action": "navigate", "url": "data:text/html;base64," + base64.StdEncoding.EncodeToString([]byte(content))}
	}
	click := map[string]any{"action": "click_selector", "selector": "#add"}
	check := map[string]any{"action": "assert_text", "selector": "#value", "expected": "1", "wait_ms": 450}
	audit := map[string]any{"action": "dom_audit"}
	broken := "<button id=add>Add</button><span id=value>0</span><div style='width:3000px'>wide</div>"
	r := run(true, nav(broken), click, check, audit)
	if r["failed_step"] != float64(3) || r["results"].([]any)[2].(map[string]any)["actual"] != "0" {
		t.Fatal(r)
	}
	t.Log("Nonfunctional click detected at step 3, got 0 instead of 1")
	if run(true, audit)["failed_action"] != "dom_audit" {
		t.Fatal("overflow missed")
	}
	if run(false, map[string]any{"action": "screenshot"})["review_needed"] != true {
		t.Fatal("no screenshot warning")
	}
	t.Log("Overflow failed explicit audit and flagged screenshot")
	run(true, nav("<script>console.error('example failure')</script>"), audit)
	t.Log("Console error surfaced")
	for _, tc := range []struct{ html, action, want string }{
		{"<button id=add disabled>add</button>", "click_selector", "disabled"},
		{"<button id=add hidden>add</button>", "click_selector", "hidden"},
		{"<button id=add>add</button><div style='position:fixed;inset:0'></div>", "click_selector", "covered"},
		{"<input readonly id=add>", "type_selector", "read-only"},
		{"<span id=add>label</span>", "type_selector", "not a text input"},
		{"<select id=add><option disabled value=x>x</option></select>", "select_selector", "unavailable option"},
	} {
		row := run(true, nav(tc.html), map[string]any{"action": tc.action, "selector": "#add", "text": "x", "value": "x"}, audit)
		if row["failed_step"] != float64(2) || !strings.Contains(row["next"].(string), tc.want) {
			t.Fatal(row)
		}
	}
	t.Log("Disabled, hidden, covered, read-only and unsuitable controls rejected")
	fixed := "<button id=add onclick=\"setTimeout(()=>document.querySelector('#value').textContent='1',100)\">Add</button><span id=value>0</span>"
	run(false, nav(fixed), click, check, audit)
	t.Log("Fixed page passed the original assertion and audit")

	// Check the actual link which preview_media hands back, including redirects.
	store := media.NewStore(b.cfgMgr, b.log, b.guard)
	b.SetMediaStore(store)
	defer store.Close()
	local := httptest.NewServer(store)
	defer local.Close()
	u, _ := url.Parse(local.URL)
	port, _ := strconv.Atoi(u.Port())
	if err := b.cfgMgr.Update(func(c *config.Config) { c.AdminPort = port }); err != nil {
		t.Fatal(err)
	}
	root := b.cfgMgr.Get().DefaultWorkspaceDir
	site := filepath.Join(root, "sample")
	if err := os.Mkdir(site, 0700); err != nil {
		t.Fatal(err)
	}
	html := "<link rel=stylesheet href=styles.css><button id=add>+</button><span id=value></span><script src=app.js></script>"
	sources := map[string]string{"index.html": html, "styles.css": "body{background-color:rgb(11, 22, 33)}", "app.js": "value.textContent=localStorage.n||'0';add.onclick=()=>{value.textContent=localStorage.n='1'}"}
	fixture := os.Getenv("HUB_TODO_FIXTURE")
	for name, body := range sources {
		if fixture != "" {
			raw, err := os.ReadFile(filepath.Join(fixture, name))
			if err != nil {
				t.Fatal(err)
			}
			body = string(raw)
		}
		if err := os.WriteFile(filepath.Join(site, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	ctx = mcp.WithSessionID(ctx, "live-check")
	id := ""
	report := func(status string, blocked bool) map[string]any {
		t.Helper()
		res := b.server.CallToolInternal(ctx, "update_progress", map[string]any{"title": "preview", "task_id": id, "deliverable": "sample/index.html", "steps": []any{
			map[string]any{"title": "build", "status": "done"}, map[string]any{"title": "浏览器视觉自检与效果验证", "status": status}}})
		var data map[string]any
		if json.Unmarshal([]byte(res.Content[0].Text), &data) != nil || res.IsError != blocked || (data["verification_pending"] == true) != blocked {
			t.Fatal(res.Content[0].Text)
		}
		id = data["task_id"].(string)
		return data
	}
	report("in_progress", false)
	pending := report("done", true)
	if pending["done"] != float64(1) || pending["status"] != "running" {
		t.Fatal(pending)
	}
	next := pending["next_call"].(map[string]any)
	res := b.server.CallToolInternal(ctx, next["tool"].(string), next["arguments"].(map[string]any))
	var links map[string]any
	if res.IsError || json.Unmarshal([]byte(res.Content[0].Text), &links) != nil || !strings.HasSuffix(links["preview_url"].(string), "/app") {
		t.Fatal("missing local app link")
	}
	open := map[string]any{"action": "navigate", "url": links["preview_url"], "wait_ms": 550}
	eval := func(js string) any {
		v := run(false, map[string]any{"action": "eval_js", "expression": js})
		return v["results"].([]any)[0].(map[string]any)["value"]
	}
	run(false, open, audit)
	report("done", true) // a visual claim needs an actual screenshot
	retry := links["next_call"].(map[string]any)
	if checkResult := b.server.CallToolInternal(ctx, retry["tool"].(string), retry["arguments"].(map[string]any)); checkResult.IsError {
		t.Fatal(checkResult.Content[0].Text)
	}
	if report("done", false)["status"] != "reported" {
		t.Fatal("did not accept verified browser steps")
	}
	t.Log("Rejected premature completion and audit-only visual claim, accepted matching live preview and screenshot")
	if eval("document.styleSheets.length>0 && !!document.querySelector('link[rel=stylesheet]').sheet") != true {
		t.Fatal("stylesheet not loaded")
	}
	if fixture != "" {
		verifyTitle := map[string]any{"action": "assert_text", "selector": "#task-list .task-title,#taskList .task-title", "expected": "HubCheck674"}
		run(false, map[string]any{"action": "type_selector", "selector": "#task-title-input,#taskTitleInput", "text": "HubCheck674"},
			map[string]any{"action": "click_selector", "selector": "#add-form button[type=submit],#addTaskForm button[type=submit]"}, verifyTitle)
		run(false, open, verifyTitle, audit)
		run(false, map[string]any{"action": "set_viewport", "width": 390, "height": 844}, map[string]any{"action": "wait", "wait_ms": 250}, audit)
		t.Log("Todo copy: linked CSS loaded, submit and reload passed, desktop and 390px audit passed")
	} else {
		run(false, click, check, open, check)
		if err := os.Remove(filepath.Join(site, "styles.css")); err != nil {
			t.Fatal(err)
		}
		r := run(true, open, audit)
		if !strings.Contains(fmt.Sprint(r), "stylesheets_not_loaded") {
			t.Fatal("stylesheet error not classified")
		}
		t.Log("App assets and reload passed, missing stylesheet detected")
	}
}
