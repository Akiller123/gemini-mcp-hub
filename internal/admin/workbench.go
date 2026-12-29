package admin

import (
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"gemini-mcp-hub/internal/mcp"
	"gemini-mcp-hub/internal/skills"
)

//go:embed workbench.html
var workbenchPage []byte

type workDraft struct {
	sync.Mutex
	text, root string
	until      time.Time
}

func (d *workDraft) get(root string, take bool) string {
	d.Lock()
	defer d.Unlock()
	if d.root != root || time.Now().After(d.until) {
		d.text = ""
	}
	s := d.text
	if take {
		d.text = ""
	}
	return s
}

type deskFile struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	When    string `json:"when"`
	Kind    string `json:"kind"`
}

func sameLocalPath(a, b string) bool {
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if strings.EqualFold(ca, cb) {
		return true
	}
	fa, errA := os.Lstat(ca)
	fb, errB := os.Lstat(cb)
	if errA != nil || errB != nil {
		return false
	}
	if fa.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || fb.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return false
	}
	return os.SameFile(fa, fb)
}

func deskRel(root, path string) (string, bool) {
	if !filepath.IsAbs(root) || !filepath.IsAbs(path) {
		return "", false
	}
	name, e := filepath.Rel(root, path)
	if e != nil || !filepath.IsLocal(name) || strings.Contains(name, ":") {
		// Retry with resolved canonical paths to handle Windows 8.3 short paths (e.g. RUNNER~1 vs runneradmin).
		rRoot, errR := filepath.EvalSymlinks(root)
		rPath, errP := filepath.EvalSymlinks(path)
		if errP != nil {
			if pDir, errD := filepath.EvalSymlinks(filepath.Dir(path)); errD == nil {
				rPath, errP = filepath.Join(pDir, filepath.Base(path)), nil
			}
		}
		if errR == nil && errP == nil {
			name, e = filepath.Rel(rRoot, rPath)
		}
	}
	if e != nil || !filepath.IsLocal(name) || strings.Contains(name, ":") {
		return "", false
	}
	name = filepath.ToSlash(name)
	for _, part := range strings.Split(name, "/") {
		if strings.HasPrefix(part, ".") {
			return "", false
		}
	}
	return name, true
}
func (a *Server) deskFiles(dir string) ([]deskFile, []string) {
	list := []deskFile{}
	pages := []string{}
	cp, _ := a.guard.ListCheckpoints(100)
	for _, c := range cp {
		name, ok := deskRel(dir, c.Path)
		if !ok {
			continue
		}
		kind := "modified"
		if !c.Existed {
			kind = "added"
		}
		if _, err := os.Stat(c.Path); os.IsNotExist(err) {
			kind = "deleted"
		}
		list = append(list, deskFile{name, c.ID, c.Timestamp, kind})
	}
	// Do not scan dependencies or follow symbolic links.
	count := 0
	if filepath.IsAbs(dir) {
		_ = filepath.WalkDir(dir, func(path string, e os.DirEntry, err error) error {
			count++
			if count > 3500 || len(pages) >= 100 {
				return filepath.SkipAll
			}
			if err != nil || e == nil || path == dir {
				return nil
			}
			name, ok := deskRel(dir, path)
			if e.IsDir() {
				if !ok || strings.Count(name, "/") >= 3 || e.Name() == "node_modules" || e.Name() == "venv" || e.Name() == "__pycache__" || e.Type()&os.ModeSymlink != 0 {
					return filepath.SkipDir
				}
				return nil
			}
			if ok && e.Type().IsRegular() && (strings.EqualFold(filepath.Ext(name), ".html") || strings.EqualFold(filepath.Ext(name), ".htm")) {
				pages = append(pages, name)
			}
			return nil
		})
	}
	return list, pages
}

func deskRead(dir, relative string) ([]byte, error) {
	f, err := os.OpenInRoot(dir, filepath.FromSlash(relative))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if stat, err := f.Stat(); err != nil || !stat.Mode().IsRegular() || stat.Size() > 400000 {
		return nil, fmt.Errorf("size or type unavailable")
	}
	data, err := io.ReadAll(io.LimitReader(f, 400001))
	if err != nil || len(data) > 400000 || !utf8.Valid(data) || strings.IndexByte(string(data), 0) >= 0 {
		return nil, fmt.Errorf("unsupported content")
	}
	return data, nil
}
func (a *Server) deskDiff(w http.ResponseWriter, dir, id string) {
	cps, _ := a.guard.ListCheckpoints(100)
	for _, cp := range cps {
		if cp.ID != id || filepath.Base(id) != id || !strings.HasPrefix(id, "cp-") {
			continue
		}
		name, ok := deskRel(dir, cp.Path)
		if !ok {
			break
		}
		real, err := a.guard.ResolvePath(cp.Path, false)
		if err != nil || !sameLocalPath(real, cp.Path) {
			break
		}
		var old []byte
		if cp.Existed {
			if cp.Backup != cp.ID+".bak" {
				break
			}
			old, err = deskRead(filepath.Join(a.cfgMgr.DataDir(), "checkpoints"), cp.Backup)
			if err != nil || fmt.Sprintf("%x", sha256.Sum256(old)) != cp.SHA256 {
				break
			}
		}
		cur, err := deskRead(dir, name)
		if err != nil && !os.IsNotExist(err) {
			break
		}
		writeJSON(w, map[string]any{"name": name, "when": cp.Timestamp, "before": a.guard.RedactOutput(string(old)), "after": a.guard.RedactOutput(string(cur))})
		return
	}
	http.Error(w, "无法展示此版本。仅支持当前工作区内 400 KB 以内的 UTF-8 文本和有效检查点。", 422)
}

func (a *Server) handleWorkbench(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	cfg := a.cfgMgr.Get()
	origin := "http://" + r.Host
	root := cfg.DefaultWorkspaceDir
	route := strings.TrimPrefix(r.URL.Path, "/api/workbench/")
	if route == "chat-link" && r.Method == "POST" && strings.HasPrefix(r.Header.Get("Origin"), "chrome-extension://") {
		a.webChat.exchange(w, r, root, true)
		return
	}
	if route == "/workbench" {
		w.Header().Set("X-Hub-Workbench", "1")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		_, _ = w.Write(workbenchPage)
		return
	}
	if route == "pickup" && r.Method == "POST" && strings.HasPrefix(r.Header.Get("Origin"), "chrome-extension://") {
		var req struct {
			Root string `json:"root"`
		}
		if json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&req) != nil || req.Root != root {
			http.Error(w, "工作区已切换", 409)
			return
		}
		writeJSON(w, map[string]any{"text": a.workDraft.get(root, true)})
		return
	}
	if r.Header.Get("X-Workbench") != "1" || (r.Header.Get("Origin") != "" && r.Header.Get("Origin") != origin) || (r.Header.Get("Sec-Fetch-Site") != "" && r.Header.Get("Sec-Fetch-Site") != "same-origin") {
		http.Error(w, "local workbench only", 403)
		return
	}
	q := r.URL.Query()
	if route != "state" && q.Get("root") != root {
		http.Error(w, "项目已切换，请刷新", 409)
		return
	}
	if route == "chat" && (r.Method == "GET" || r.Method == "POST") {
		a.webChat.exchange(w, r, root, false)
		return
	}
	if route == "draft" && r.Method == "POST" {
		var req struct {
			Text string `json:"text"`
		}
		if json.NewDecoder(io.LimitReader(r.Body, 65536)).Decode(&req) != nil || len(req.Text) > 48000 {
			http.Error(w, "任务内容过长", 400)
			return
		}
		d := &a.workDraft
		d.Lock()
		d.text = strings.TrimSpace(req.Text)
		d.root = root
		d.until = time.Now().Add(20 * time.Minute)
		d.Unlock()
		writeJSON(w, map[string]any{"ok": true})
		return
	}
	if r.Method != "GET" {
		http.Error(w, "GET required", 405)
		return
	}
	switch route {
	case "mentions":
		var results = []string{}
		query := strings.ToLower(strings.TrimSpace(q.Get("q")))
		count := 0
		if filepath.IsAbs(root) {
			_ = filepath.WalkDir(root, func(p string, e os.DirEntry, err error) error {
				count++
				if count > 6000 || len(results) >= 75 {
					return filepath.SkipAll
				}
				if err != nil || p == root {
					return nil
				}
				name, ok := deskRel(root, p)
				if !ok || e.Type()&os.ModeSymlink != 0 || e.Name() == "node_modules" || e.Name() == "venv" || e.Name() == "__pycache__" || strings.Count(name, "/") > 7 {
					if e.IsDir() {
						return filepath.SkipDir
					}
					return nil
				}
				if strings.Contains(strings.ToLower(name), query) && (e.IsDir() || e.Type().IsRegular()) {
					if _, err := a.guard.ResolvePath(p, false); err == nil {
						if e.IsDir() {
							name += "/"
						}
						results = append(results, name)
					}
				}
				return nil
			})
		}
		writeJSON(w, results)
	case "state":
		snap := a.projects.snapshot()
		projects := []map[string]string{}
		for _, p := range snap.Projects {
			if p.Path != "" {
				projects = append(projects, map[string]string{"id": p.ID, "name": p.Name, "path": p.Path})
			}
		}
		flow := map[string]any{}
		if backend, ok := a.workflowUI.(interface{ WorkbenchSnapshot(string) map[string]any }); ok {
			flow = backend.WorkbenchSnapshot(root)
			delete(flow, "pendingChoices")
		}
		files, pages := a.deskFiles(root)
		n := 0
		if a.mcpSrv != nil {
			n = a.mcpSrv.ToolCount()
		}
		relay := false
		if a.tun != nil {
			relay = a.tun.Status().Connected
		}
		writeJSON(w, map[string]any{"version": mcp.ServerVersion, "projects": projects, "active": snap.ActiveProjectID, "root": root, "mode": cfg.ExecutionMode, "tools": n, "connected": relay, "workflow": flow, "changes": files, "pages": pages, "draft": a.workDraft.get(root, false) != ""})
	case "diff":
		a.deskDiff(w, root, q.Get("id"))
	case "skills":
		list := skills.Discover(root, a.guard)
		if id := q.Get("id"); id != "" {
			for _, s := range list {
				if s.ID != id {
					continue
				}
				text, err := s.Read(a.guard, q.Get("ref"))
				if err != nil {
					break
				}
				writeJSON(w, map[string]any{"text": text, "refs": s.References()})
				return
			}
			http.Error(w, "技能文档不可用", 404)
			return
		}
		enabled := true
		for _, name := range cfg.DisabledTools {
			if name == "skill_library" {
				enabled = false
			}
		}
		writeJSON(w, map[string]any{"items": list, "enabled": enabled})
	case "preview":
		path := q.Get("path")
		f := filepath.Join(root, filepath.FromSlash(path))
		name, ok := deskRel(root, f)
		real, err := a.guard.ResolvePath(f, false)
		if !ok || name != path || err != nil || !sameLocalPath(real, f) || a.media == nil {
			http.Error(w, "仅可预览当前项目内的网页", 403)
			return
		}
		info, err := os.Stat(real)
		if err != nil || !info.Mode().IsRegular() {
			http.Error(w, "网页不存在", 404)
			return
		}
		addr, err := a.media.WorkbenchPreview(real)
		if err != nil {
			http.Error(w, "无法启动静态预览", 422)
			return
		}
		writeJSON(w, map[string]any{"url": addr})
	default:
		http.NotFound(w, r)
	}
}
