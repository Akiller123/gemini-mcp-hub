package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/logger"
	"gemini-mcp-hub/internal/mcp"
	"gemini-mcp-hub/internal/media"
	"gemini-mcp-hub/internal/security"
	"gemini-mcp-hub/internal/tools"
)

func TestWorkbenchIntegration(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "north-studio")
	helper := func(path, text string) {
		t.Helper()
		p := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	helper(".agents/skills/review/SKILL.md", "---\nname: 网页审核\ndescription: >-\n  测试页面交互与持久化\n  Narrow viewport checks\n---\n# Review\n\nVerify the counter and check its initial state.")
	helper(".agents/skills/review/references/test.md", "fixture reference")
	helper("index.html", "<!doctype html><title>Demo</title><link rel=stylesheet href='main.css'><h1>Studio</h1>\n<p>Original</p>")
	helper("main.css", "body { padding: 20px; color: #206d63 }")
	cfg, err := config.Load(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err = cfg.Update(func(c *config.Config) {
		c.DefaultWorkspaceDir = root
		c.AllowedRoots = []string{root}
		c.WorkspaceLock = true
	}); err != nil {
		t.Fatal(err)
	}
	log, err := logger.New(dir, "INFO", 5, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()
	guard := security.NewGuard(cfg)
	ms := media.NewStore(cfg, log, guard)
	defer ms.Close()
	mc := mcp.NewServer(cfg, log, guard)
	defer mc.Close()
	b := tools.NewBundle(cfg, log, guard)
	b.SetMediaStore(ms)
	b.RegisterAll(mc)
	defer b.Shutdown()
	srv := New(cfg, log, guard, mc, nil, ms, nil)
	srv.SetWorkflowUIProvider(b)
	srv.projects.data.Projects = []ProjectItem{{ID: "one", Name: "North Studio", Path: root}}
	srv.projects.data.ActiveProjectID = "one"
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	if err := cfg.Update(func(c *config.Config) { c.AdminPort = ts.Listener.Addr().(*net.TCPAddr).Port }); err != nil {
		t.Fatal(err)
	}
	ctx := mcp.WithSessionID(context.Background(), "desk-test")
	call := func(name string, args map[string]any) string {
		t.Helper()
		r := mc.CallToolInternal(ctx, name, args)
		if r.IsError {
			t.Fatal(r.Content[0].Text)
		}
		return r.Content[0].Text
	}
	if s := call("project_bootstrap", map[string]any{"goal": "网页审核"}); !strings.Contains(s, "project:review") {
		t.Fatal(s)
	}
	if s := call("skill_library", map[string]any{"id": "project:review", "reference": "references/test.md"}); !strings.Contains(s, "fixture reference") {
		t.Fatal(s)
	}
	for _, name := range []string{"../index.html", "references/../../SKILL.md", "x.sh"} {
		if !mc.CallToolInternal(ctx, "skill_library", map[string]any{"id": "project:review", "reference": name}).IsError {
			t.Fatal(name)
		}
	}
	call("update_progress", map[string]any{"title": "构建本地计数器与响应式页面", "steps": []any{map[string]any{"title": "检查工作区与现有文件", "status": "done"}, map[string]any{"title": "实现计数器和重置按钮", "status": "done"}, map[string]any{"title": "检查窄屏布局和交互效果", "status": "in_progress"}, map[string]any{"title": "交付预览链接", "status": "pending"}}})
	call("write_file", map[string]any{"path": "index.html", "content": "<!doctype html><title>Demo</title><link rel=stylesheet href='main.css'><h1>Studio</h1>\n<button id='add' onclick='this.textContent=1'>0</button>"})
	do := func(method, route, origin, body string, code int) string {
		t.Helper()
		req, _ := http.NewRequest(method, ts.URL+"/api/workbench/"+route, strings.NewReader(body))
		req.Header.Set("Origin", origin)
		req.Header.Set("X-Workbench", "1")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		raw, _ := io.ReadAll(res.Body)
		if res.StatusCode != code {
			t.Fatal(res.StatusCode, string(raw))
		}
		return string(raw)
	}
	do("GET", "state", "https://example.org", "", 403)
	do("POST", "chat-link", "https://example.org", "{}", 403)
	do("GET", "chat?root="+url.QueryEscape(root), "https://example.org", "", 403)
	param := "?root=" + url.QueryEscape(root)
	var snap struct{ Changes []deskFile }
	raw := do("GET", "state", ts.URL, "", 200)
	if !strings.Contains(raw, "重置按钮") || json.Unmarshal([]byte(raw), &snap) != nil || len(snap.Changes) != 1 {
		t.Fatal(raw)
	}
	diff := do("GET", "diff"+param+"&id="+snap.Changes[0].Version, ts.URL, "", 200)
	if !strings.Contains(diff, "Original") || !strings.Contains(diff, "onclick") {
		t.Fatal(diff)
	}
	do("GET", "diff"+param+"&id=never", ts.URL, "", 422)
	do("GET", "preview"+param+"&path=../outside.html", ts.URL, "", 403)
	do("GET", "skills?root=bad", ts.URL, "", 409)
	if !strings.Contains(do("GET", "skills"+param, ts.URL, "", 200), "Narrow viewport") {
		t.Fatal("metadata")
	}
	do("POST", "draft"+param, ts.URL, `{"text":"workbench fixture"}`, 200)
	body, _ := json.Marshal(map[string]string{"root": root})
	for i := 0; i < 2; i++ {
		s := do("POST", "pickup", "chrome-extension://fixture", string(body), 200)
		if strings.Contains(s, "workbench fixture") != (i == 0) {
			t.Fatal(s)
		}
	}
	var v struct{ URL string }
	if json.Unmarshal([]byte(do("GET", "preview"+param+"&path=index.html", ts.URL, "", 200)), &v) != nil || len(ms.List(100)) != 0 {
		t.Fatal("preview must stay local")
	}
	res, err := http.Get(v.URL)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if !strings.Contains(res.Header.Get("Content-Security-Policy"), "frame-ancestors "+ts.URL) {
		t.Fatal(res.Header)
	}
	other := t.TempDir()
	do("POST", "draft"+param, ts.URL, `{"text":"only for North Studio"}`, 200)
	switchRoot := func(dir string) {
		if err := cfg.Update(func(c *config.Config) {
			c.AllowedRoots = []string{root, other}
			c.DefaultWorkspaceDir = dir
		}); err != nil {
			t.Fatal(err)
		}
	}
	switchRoot(other)
	do("POST", "pickup", "chrome-extension://fixture", string(body), 409)
	do("GET", "diff"+param+"&id="+snap.Changes[0].Version, ts.URL, "", 409)
	current := do("GET", "state", ts.URL, "", 200)
	if strings.Contains(current, "重置按钮") || strings.Contains(current, snap.Changes[0].Version) || strings.Contains(current, `"draft":true`) {
		t.Fatal("cross-project leak")
	}
	if res, err := http.Get(v.URL); err != nil {
		t.Fatal(err)
	} else {
		res.Body.Close()
		if res.StatusCode != 404 {
			t.Fatal("preview still available after workspace switch")
		}
	}
	switchRoot(root)
	if addr := os.Getenv("HUB_WORKBENCH_FIXTURE"); addr != "" {
		if err := os.WriteFile(addr, []byte(ts.URL+"/workbench"), 0600); err != nil {
			t.Fatal(err)
		}
		fmt.Println("workbench ready")
		for n := 0; n < 900; n++ {
			if _, err := os.Stat(addr + ".done"); err == nil {
				break
			}
			time.Sleep(200 * time.Millisecond)
		}
	}
}
