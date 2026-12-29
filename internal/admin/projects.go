package admin

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/media"
)

type ProjectChat struct {
	ChatID      string `json:"chatId"`
	Title       string `json:"title"`
	TitleSource string `json:"titleSource,omitempty"` // user | native_sidebar | progress | cleaned_prompt | fallback
	TitleLocked bool   `json:"titleLocked,omitempty"`
	URL         string `json:"url"`
	Pinned      bool   `json:"pinned,omitempty"`
	UpdatedAt   string `json:"updatedAt"`
}

var (
	reNamedHubMention = regexp.MustCompile(`(?i)@(?:Gemini\s+(?:MCP|Local\s+Master)\s+Hub|antigravity-[a-z0-9_-]+|local-dev-agent)`)
	reGenericMention  = regexp.MustCompile(`@[A-Za-z0-9_.-]{2,48}`)
	reWorkspaceBoiler = regexp.MustCompile(`(?:请)?基于工作区目录\s+[^\s：:，,。！？!\n]+\s*(?:完成任务|处理|执行|开发)?[：:，,\s]*`)
	reProjectBracket  = regexp.MustCompile(`^【项目[：:][^】]{1,40}】\s*`)
	reWinPathNoise    = regexp.MustCompile(`(?i)[A-Z]:\\[^\s"'<>|]+`)
	reGreetingPrefix  = regexp.MustCompile(`^(?:(?:你好|您好|哈喽|嗨|hello|hi|hey)[！!，,。\s]*|(?:请|麻烦|可以|能不能|帮我|帮忙|为我|给我|请你|请帮我|麻烦帮我|麻烦你|我现在正在|我正在)[：:，,\s]*)+`)
)

func titleSourceRank(src string) int {
	switch strings.ToLower(strings.TrimSpace(src)) {
	case "user":
		return 5
	case "native_sidebar":
		return 4
	case "progress":
		return 3
	case "cleaned_prompt":
		return 2
	case "fallback":
		return 1
	default:
		return 0
	}
}

func isPlaceholderOrDirtyTitle(t string) bool {
	s := strings.TrimSpace(t)
	if s == "" {
		return true
	}
	low := strings.ToLower(s)
	if strings.HasPrefix(s, "Gemini 对话 ") || strings.HasPrefix(s, "新对话") || strings.HasPrefix(s, "正在生成") || low == "new chat" || low == "gemini" {
		return true
	}
	if strings.HasPrefix(s, "@") {
		return true
	}
	if reNamedHubMention.MatchString(s) || reWorkspaceBoiler.MatchString(s) {
		return true
	}
	if reGreetingPrefix.MatchString(s) && len([]rune(s)) >= 12 {
		return true
	}
	return false
}

func cleanAutoChatTitle(raw string) (string, string) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "fallback"
	}
	// Replace newlines and collapse spaces
	s = strings.Join(strings.Fields(s), " ")
	s = reNamedHubMention.ReplaceAllString(s, " ")
	s = reGenericMention.ReplaceAllString(s, " ")
	s = reWorkspaceBoiler.ReplaceAllString(s, " ")
	s = reProjectBracket.ReplaceAllString(s, " ")
	s = reWinPathNoise.ReplaceAllString(s, " ")
	s = strings.Join(strings.Fields(s), " ")
	s = reGreetingPrefix.ReplaceAllString(s, "")
	s = strings.TrimLeft(s, "：:，,。.！!、；;-—~ \t")
	s = strings.TrimSpace(s)
	// Strip pure ellipsis remnants from truncated "@antigravity-local-agent..."
	sNoDots := strings.Trim(s, ".…· ")
	if len([]rune(sNoDots)) < 2 {
		return "", "fallback"
	}
	// Cut at first natural sentence boundary if long
	runes := []rune(s)
	if len(runes) > 28 {
		cut := 28
		for i := 10; i < 28; i++ {
			switch runes[i] {
			case '。', '！', '？', '!', '?', '\n':
				cut = i
				goto doneCut
			}
		}
	doneCut:
		s = strings.TrimRight(string(runes[:cut]), "：:，,、；;-— ")
		if len([]rune(s)) >= 28 {
			s += "…"
		}
	}
	return s, "cleaned_prompt"
}

type ProjectItem struct {
	ID        string        `json:"id"`
	Name      string        `json:"name"`
	Path      string        `json:"path"`
	Color     string        `json:"color"`
	Pinned    bool          `json:"pinned,omitempty"`
	Collapsed bool          `json:"collapsed,omitempty"`
	Chats     []ProjectChat `json:"chats"`
	CreatedAt string        `json:"createdAt"`
	UpdatedAt string        `json:"updatedAt"`
}

type ProjectStoreData struct {
	ActiveProjectID string        `json:"activeProjectId"`
	Projects        []ProjectItem `json:"projects"`
}

type projectStore struct {
	mu   sync.RWMutex
	path string
	data ProjectStoreData
}

var defaultProjectColors = []string{"#60a5fa", "#a78bfa", "#34d399", "#f472b6", "#fbbf24", "#22d3ee", "#fb7185"}

func newProjectStore(dataDir string) *projectStore {
	ps := &projectStore{
		path: filepath.Join(dataDir, "projects.json"),
		data: ProjectStoreData{Projects: []ProjectItem{}},
	}
	ps.load()
	return ps
}

func (ps *projectStore) load() {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	raw, err := os.ReadFile(ps.path)
	if err != nil {
		return
	}
	var parsed ProjectStoreData
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return
	}
	if parsed.Projects == nil {
		parsed.Projects = []ProjectItem{}
	}
	healed := false
	for i := range parsed.Projects {
		if parsed.Projects[i].Chats == nil {
			parsed.Projects[i].Chats = []ProjectChat{}
		}
		if parsed.Projects[i].Color == "" {
			parsed.Projects[i].Color = defaultProjectColors[i%len(defaultProjectColors)]
		}
		for j := range parsed.Projects[i].Chats {
			ch := &parsed.Projects[i].Chats[j]
			if ch.TitleLocked || ch.TitleSource == "user" {
				continue
			}
			if isPlaceholderOrDirtyTitle(ch.Title) {
				cleaned, src := cleanAutoChatTitle(ch.Title)
				if cleaned != "" && cleaned != ch.Title {
					ch.Title = cleaned
					ch.TitleSource = src
					healed = true
				} else if strings.HasPrefix(strings.TrimSpace(ch.Title), "@") {
					// Pure "@antigravity-local-agent..." with nothing left -> mark fallback so extension auto-heals from native sidebar!
					shortID := ch.ChatID
					if len(shortID) > 6 {
						shortID = shortID[:6]
					}
					ch.Title = "新对话 · " + shortID
					ch.TitleSource = "fallback"
					healed = true
				} else if ch.TitleSource == "" {
					ch.TitleSource = "fallback"
					healed = true
				}
			}
		}
	}
	ps.data = parsed
	if healed {
		_ = ps.saveLocked()
	}
}

func (ps *projectStore) saveLocked() error {
	if ps.data.Projects == nil {
		ps.data.Projects = []ProjectItem{}
	}
	if err := os.MkdirAll(filepath.Dir(ps.path), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(ps.data, "", "  ")
	if err != nil {
		return err
	}
	tmp := ps.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, ps.path)
}

func (ps *projectStore) snapshot() ProjectStoreData {
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	out := ProjectStoreData{
		ActiveProjectID: ps.data.ActiveProjectID,
		Projects:        make([]ProjectItem, len(ps.data.Projects)),
	}
	for i, p := range ps.data.Projects {
		cp := p
		cp.Chats = append([]ProjectChat(nil), p.Chats...)
		out.Projects[i] = cp
	}
	return out
}

func newProjectID() string {
	b := make([]byte, 5)
	_, _ = rand.Read(b)
	return "proj-" + hex.EncodeToString(b)
}

func sortProjectsLocked(list []ProjectItem) {
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].Pinned != list[j].Pinned {
			return list[i].Pinned
		}
		return list[i].UpdatedAt > list[j].UpdatedAt
	})
}

func sortChats(list []ProjectChat) {
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].Pinned != list[j].Pinned {
			return list[i].Pinned
		}
		return list[i].UpdatedAt > list[j].UpdatedAt
	})
}

func isPathWithinRoot(root, target string) bool {
	absRoot, err1 := filepath.Abs(root)
	absTarget, err2 := filepath.Abs(target)
	if err1 != nil || err2 != nil {
		return false
	}
	rClean := strings.ToLower(filepath.Clean(absRoot))
	tClean := strings.ToLower(filepath.Clean(absTarget))
	if rClean == tClean {
		return true
	}
	if !strings.HasSuffix(rClean, string(os.PathSeparator)) {
		rClean += string(os.PathSeparator)
	}
	return strings.HasPrefix(tClean, rClean)
}

// ensureProjectRootAllowed adds dir to AllowedRoots if not already covered, and optionally sets DefaultWorkspaceDir.
func (a *Server) syncWorkspacePath(dir string, setDefault bool) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return
	}
	st, err := os.Stat(absDir)
	if err != nil || !st.IsDir() {
		return
	}
	_ = a.cfgMgr.Update(func(c *config.Config) {
		covered := false
		for _, r := range c.AllowedRoots {
			if isPathWithinRoot(r, absDir) {
				covered = true
				break
			}
		}
		if !covered {
			c.AllowedRoots = append(c.AllowedRoots, absDir)
		}
		if setDefault {
			c.DefaultWorkspaceDir = absDir
		}
	})
}

func setExtCORS(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
}

func (a *Server) handleProjectsList(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	snap := a.projects.snapshot()
	cfg := a.cfgMgr.Get()
	writeJSON(w, map[string]any{
		"ok":                  true,
		"activeProjectId":     snap.ActiveProjectID,
		"defaultWorkspaceDir": cfg.DefaultWorkspaceDir,
		"workspaceLock":       cfg.WorkspaceLock,
		"executionMode":       cfg.ExecutionMode,
		"autoApproveWeb":      cfg.AutoApproveWeb,
		"uiTheme":             cfg.UITheme,
		"projects":            snap.Projects,
	})
}

func (a *Server) handleProjectCreate(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		Name       string `json:"name"`
		Path       string `json:"path"`
		Color      string `json:"color"`
		MakeActive bool   `json:"makeActive"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	pPath := strings.TrimSpace(body.Path)
	if pPath != "" {
		if abs, err := filepath.Abs(pPath); err == nil {
			pPath = filepath.Clean(abs)
		}
	}
	name := strings.TrimSpace(body.Name)
	if name == "" && pPath != "" {
		name = filepath.Base(pPath)
	}
	if name == "" {
		http.Error(w, "project name or local path is required", http.StatusBadRequest)
		return
	}

	now := time.Now().Format(time.RFC3339)
	a.projects.mu.Lock()
	// Avoid duplicating an identical local folder path
	if pPath != "" {
		for i := range a.projects.data.Projects {
			if strings.EqualFold(a.projects.data.Projects[i].Path, pPath) {
				existing := a.projects.data.Projects[i]
				if body.MakeActive {
					a.projects.data.ActiveProjectID = existing.ID
					_ = a.projects.saveLocked()
				}
				a.projects.mu.Unlock()
				if body.MakeActive {
					a.syncWorkspacePath(existing.Path, true)
				}
				snap := a.projects.snapshot()
				writeJSON(w, map[string]any{
					"ok":                  true,
					"existed":             true,
					"project":             existing,
					"activeProjectId":     snap.ActiveProjectID,
					"defaultWorkspaceDir": a.cfgMgr.Get().DefaultWorkspaceDir,
					"projects":            snap.Projects,
				})
				return
			}
		}
	}

	color := strings.TrimSpace(body.Color)
	if color == "" {
		color = defaultProjectColors[len(a.projects.data.Projects)%len(defaultProjectColors)]
	}
	item := ProjectItem{
		ID:        newProjectID(),
		Name:      name,
		Path:      pPath,
		Color:     color,
		Chats:     []ProjectChat{},
		CreatedAt: now,
		UpdatedAt: now,
	}
	a.projects.data.Projects = append([]ProjectItem{item}, a.projects.data.Projects...)
	sortProjectsLocked(a.projects.data.Projects)
	if body.MakeActive || a.projects.data.ActiveProjectID == "" {
		a.projects.data.ActiveProjectID = item.ID
	}
	activeNow := a.projects.data.ActiveProjectID == item.ID
	_ = a.projects.saveLocked()
	a.projects.mu.Unlock()

	if pPath != "" {
		a.syncWorkspacePath(pPath, activeNow)
	}
	a.log.Info("projects", "Created project folder", map[string]any{"id": item.ID, "name": item.Name, "path": item.Path})

	snap := a.projects.snapshot()
	writeJSON(w, map[string]any{
		"ok":                  true,
		"project":             item,
		"activeProjectId":     snap.ActiveProjectID,
		"defaultWorkspaceDir": a.cfgMgr.Get().DefaultWorkspaceDir,
		"projects":            snap.Projects,
	})
}

func (a *Server) handleProjectUpdate(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		ID        string  `json:"id"`
		Name      *string `json:"name"`
		Path      *string `json:"path"`
		Color     *string `json:"color"`
		Pinned    *bool   `json:"pinned"`
		Collapsed *bool   `json:"collapsed"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(body.ID)
	if id == "" {
		http.Error(w, "project id is required", http.StatusBadRequest)
		return
	}

	var updatedPath string
	var isActive bool
	found := false

	a.projects.mu.Lock()
	for i := range a.projects.data.Projects {
		if a.projects.data.Projects[i].ID == id {
			found = true
			if body.Name != nil && strings.TrimSpace(*body.Name) != "" {
				a.projects.data.Projects[i].Name = strings.TrimSpace(*body.Name)
			}
			if body.Path != nil {
				p := strings.TrimSpace(*body.Path)
				if p != "" {
					if abs, err := filepath.Abs(p); err == nil {
						p = filepath.Clean(abs)
					}
				}
				a.projects.data.Projects[i].Path = p
				updatedPath = p
			}
			if body.Color != nil && strings.TrimSpace(*body.Color) != "" {
				a.projects.data.Projects[i].Color = strings.TrimSpace(*body.Color)
			}
			if body.Pinned != nil {
				a.projects.data.Projects[i].Pinned = *body.Pinned
			}
			if body.Collapsed != nil {
				a.projects.data.Projects[i].Collapsed = *body.Collapsed
			}
			if body.Collapsed == nil {
				a.projects.data.Projects[i].UpdatedAt = time.Now().Format(time.RFC3339)
			}
			isActive = a.projects.data.ActiveProjectID == id
			break
		}
	}
	if found {
		sortProjectsLocked(a.projects.data.Projects)
		_ = a.projects.saveLocked()
	}
	a.projects.mu.Unlock()

	if !found {
		http.Error(w, "project not found", http.StatusNotFound)
		return
	}
	if updatedPath != "" {
		a.syncWorkspacePath(updatedPath, isActive)
	}
	snap := a.projects.snapshot()
	writeJSON(w, map[string]any{
		"ok":                  true,
		"activeProjectId":     snap.ActiveProjectID,
		"defaultWorkspaceDir": a.cfgMgr.Get().DefaultWorkspaceDir,
		"projects":            snap.Projects,
	})
}

func (a *Server) handleProjectDelete(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(body.ID)
	a.projects.mu.Lock()
	next := make([]ProjectItem, 0, len(a.projects.data.Projects))
	for _, p := range a.projects.data.Projects {
		if p.ID != id {
			next = append(next, p)
		}
	}
	a.projects.data.Projects = next
	if a.projects.data.ActiveProjectID == id {
		a.projects.data.ActiveProjectID = ""
		if len(next) > 0 {
			a.projects.data.ActiveProjectID = next[0].ID
		}
	}
	_ = a.projects.saveLocked()
	a.projects.mu.Unlock()

	snap := a.projects.snapshot()
	writeJSON(w, map[string]any{
		"ok":                  true,
		"activeProjectId":     snap.ActiveProjectID,
		"defaultWorkspaceDir": a.cfgMgr.Get().DefaultWorkspaceDir,
		"projects":            snap.Projects,
	})
}

func (a *Server) handleProjectActivate(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(body.ID)
	var chosen *ProjectItem

	a.projects.mu.Lock()
	if id == "" {
		a.projects.data.ActiveProjectID = ""
		_ = a.projects.saveLocked()
	} else {
		for i := range a.projects.data.Projects {
			if a.projects.data.Projects[i].ID == id {
				a.projects.data.ActiveProjectID = id
				cp := a.projects.data.Projects[i]
				chosen = &cp
				_ = a.projects.saveLocked()
				break
			}
		}
	}
	a.projects.mu.Unlock()

	if id != "" && chosen == nil {
		http.Error(w, "project not found", http.StatusNotFound)
		return
	}
	if chosen != nil && chosen.Path != "" {
		a.syncWorkspacePath(chosen.Path, true)
		a.log.Info("projects", "Switched active local workspace", map[string]any{
			"project": chosen.Name,
			"path":    chosen.Path,
		})
	}
	snap := a.projects.snapshot()
	cfg := a.cfgMgr.Get()
	writeJSON(w, map[string]any{
		"ok":                  true,
		"activeProjectId":     snap.ActiveProjectID,
		"defaultWorkspaceDir": cfg.DefaultWorkspaceDir,
		"workspaceLock":       cfg.WorkspaceLock,
		"project":             chosen,
		"projects":            snap.Projects,
	})
}

func (a *Server) handleProjectChatAssign(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	type assignItem struct {
		ProjectID   string `json:"projectId"`
		ChatID      string `json:"chatId"`
		Title       string `json:"title"`
		TitleSource string `json:"titleSource"`
		TitleLocked *bool  `json:"titleLocked"`
		URL         string `json:"url"`
		Pinned      *bool  `json:"pinned"`
	}
	var body struct {
		ProjectID   string       `json:"projectId"`
		ChatID      string       `json:"chatId"`
		Title       string       `json:"title"`
		TitleSource string       `json:"titleSource"`
		TitleLocked *bool        `json:"titleLocked"`
		URL         string       `json:"url"`
		Pinned      *bool        `json:"pinned"`
		Activate    *bool        `json:"activate"`
		Items       []assignItem `json:"items"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	batch := body.Items
	if len(batch) == 0 && strings.TrimSpace(body.ChatID) != "" {
		batch = []assignItem{{
			ProjectID:   body.ProjectID,
			ChatID:      body.ChatID,
			Title:       body.Title,
			TitleSource: body.TitleSource,
			TitleLocked: body.TitleLocked,
			URL:         body.URL,
			Pinned:      body.Pinned,
		}}
	}
	if len(batch) == 0 {
		http.Error(w, "chatId is required", http.StatusBadRequest)
		return
	}

	shouldActivate := false
	if body.Activate != nil {
		shouldActivate = *body.Activate
	} else if len(batch) == 1 {
		shouldActivate = true
	}
	var activatedProj *ProjectItem

	now := time.Now().Format(time.RFC3339)
	a.projects.mu.Lock()
	for _, it := range batch {
		cid := strings.TrimSpace(it.ChatID)
		pid := strings.TrimSpace(it.ProjectID)
		if cid == "" || pid == "" {
			continue
		}
		u := strings.TrimSpace(it.URL)
		if u == "" {
			u = "https://gemini.google.com/app/" + cid
		}

		// Preserve existing pinned & title lock state if moving or updating title
		var prev *ProjectChat
		for i := range a.projects.data.Projects {
			chats := a.projects.data.Projects[i].Chats
			filtered := chats[:0]
			for _, ch := range chats {
				if ch.ChatID == cid {
					cp := ch
					prev = &cp
					continue
				}
				filtered = append(filtered, ch)
			}
			a.projects.data.Projects[i].Chats = filtered
		}

		pin := prev != nil && prev.Pinned
		if it.Pinned != nil {
			pin = *it.Pinned
		}

		inSource := strings.TrimSpace(it.TitleSource)
		locked := prev != nil && prev.TitleLocked
		if it.TitleLocked != nil {
			locked = *it.TitleLocked
		} else if inSource == "user" {
			locked = true
		}

		title := strings.TrimSpace(it.Title)
		titleSource := inSource

		// If existing chat was manually locked by the user, don't let non-user sync overwrite it
		if prev != nil && prev.TitleLocked && locked && inSource != "user" {
			title = prev.Title
			titleSource = prev.TitleSource
			if titleSource == "" {
				titleSource = "user"
			}
		} else {
			if titleSource != "user" && isPlaceholderOrDirtyTitle(title) {
				cleaned, src := cleanAutoChatTitle(title)
				if cleaned != "" {
					title = cleaned
					if titleSource == "" || titleSource == "native_sidebar" || titleSource == "fallback" {
						titleSource = src
					}
				} else {
					shortID := cid
					if len(shortID) > 6 {
						shortID = shortID[:6]
					}
					title = "新对话 · " + shortID
					titleSource = "fallback"
				}
			}
			if title == "" {
				shortID := cid
				if len(shortID) > 6 {
					shortID = shortID[:6]
				}
				title = "新对话 · " + shortID
				if titleSource == "" {
					titleSource = "fallback"
				}
			}
			if titleSource == "" {
				if locked {
					titleSource = "user"
				} else if prev != nil && prev.TitleSource != "" && prev.Title == title {
					titleSource = prev.TitleSource
				} else {
					titleSource = "native_sidebar"
				}
			}
		}

		for i := range a.projects.data.Projects {
			if a.projects.data.Projects[i].ID == pid {
				a.projects.data.Projects[i].Chats = append([]ProjectChat{{
					ChatID:      cid,
					Title:       title,
					TitleSource: titleSource,
					TitleLocked: locked,
					URL:         u,
					Pinned:      pin,
					UpdatedAt:   now,
				}}, a.projects.data.Projects[i].Chats...)
				sortChats(a.projects.data.Projects[i].Chats)
				a.projects.data.Projects[i].UpdatedAt = now
				if shouldActivate {
					a.projects.data.ActiveProjectID = pid
					cp := a.projects.data.Projects[i]
					activatedProj = &cp
				}
				break
			}
		}
	}
	sortProjectsLocked(a.projects.data.Projects)
	_ = a.projects.saveLocked()
	a.projects.mu.Unlock()

	if activatedProj != nil && activatedProj.Path != "" {
		a.syncWorkspacePath(activatedProj.Path, true)
		a.log.Info("projects", "Synced active workspace on chat assign", map[string]any{
			"project": activatedProj.Name,
			"path":    activatedProj.Path,
		})
	}

	snap := a.projects.snapshot()
	cfg := a.cfgMgr.Get()
	writeJSON(w, map[string]any{
		"ok":                  true,
		"activeProjectId":     snap.ActiveProjectID,
		"defaultWorkspaceDir": cfg.DefaultWorkspaceDir,
		"workspaceLock":       cfg.WorkspaceLock,
		"executionMode":       cfg.ExecutionMode,
		"autoApproveWeb":      cfg.AutoApproveWeb,
		"uiTheme":             cfg.UITheme,
		"projects":            snap.Projects,
	})
}

func (a *Server) handleProjectChatRemove(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		ProjectID string `json:"projectId"`
		ChatID    string `json:"chatId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	cid := strings.TrimSpace(body.ChatID)
	pid := strings.TrimSpace(body.ProjectID)

	a.projects.mu.Lock()
	for i := range a.projects.data.Projects {
		if pid != "" && a.projects.data.Projects[i].ID != pid {
			continue
		}
		chats := a.projects.data.Projects[i].Chats
		filtered := make([]ProjectChat, 0, len(chats))
		for _, ch := range chats {
			if ch.ChatID != cid {
				filtered = append(filtered, ch)
			}
		}
		a.projects.data.Projects[i].Chats = filtered
	}
	_ = a.projects.saveLocked()
	a.projects.mu.Unlock()

	snap := a.projects.snapshot()
	writeJSON(w, map[string]any{
		"ok":                  true,
		"activeProjectId":     snap.ActiveProjectID,
		"defaultWorkspaceDir": a.cfgMgr.Get().DefaultWorkspaceDir,
		"projects":            snap.Projects,
	})
}

// handleProjectChatSyncTitles silently upgrades unlocked chat titles when higher-priority
// sources (e.g. Gemini's generated native sidebar title or update_progress mission title) become available.
func (a *Server) handleProjectChatSyncTitles(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		Updates []struct {
			ChatID      string `json:"chatId"`
			Title       string `json:"title"`
			TitleSource string `json:"titleSource"`
		} `json:"updates"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	updatedCount := 0
	a.projects.mu.Lock()
	for _, up := range body.Updates {
		cid := strings.TrimSpace(up.ChatID)
		rawTitle := strings.TrimSpace(up.Title)
		src := strings.TrimSpace(up.TitleSource)
		if cid == "" || rawTitle == "" {
			continue
		}
		if src == "" {
			src = "native_sidebar"
		}
		// Never accept raw dirty mentions or placeholders as native_sidebar
		if src == "native_sidebar" && isPlaceholderOrDirtyTitle(rawTitle) {
			cleaned, csrc := cleanAutoChatTitle(rawTitle)
			if cleaned == "" {
				continue
			}
			rawTitle = cleaned
			src = csrc
		} else if src == "cleaned_prompt" {
			cleaned, csrc := cleanAutoChatTitle(rawTitle)
			if cleaned == "" {
				continue
			}
			rawTitle = cleaned
			src = csrc
		}
		inRank := titleSourceRank(src)
		if inRank <= 1 {
			continue
		}

		for i := range a.projects.data.Projects {
			for j := range a.projects.data.Projects[i].Chats {
				ch := &a.projects.data.Projects[i].Chats[j]
				if ch.ChatID != cid {
					continue
				}
				if ch.TitleLocked || ch.TitleSource == "user" {
					continue
				}
				curRank := titleSourceRank(ch.TitleSource)
				curDirty := isPlaceholderOrDirtyTitle(ch.Title)
				if curDirty {
					curRank = 1
				}
				if inRank >= curRank && ch.Title != rawTitle {
					ch.Title = rawTitle
					ch.TitleSource = src
					updatedCount++
				}
			}
		}
	}
	if updatedCount > 0 {
		_ = a.projects.saveLocked()
	}
	a.projects.mu.Unlock()

	snap := a.projects.snapshot()
	cfg := a.cfgMgr.Get()
	writeJSON(w, map[string]any{
		"ok":                  true,
		"updatedCount":        updatedCount,
		"activeProjectId":     snap.ActiveProjectID,
		"defaultWorkspaceDir": cfg.DefaultWorkspaceDir,
		"workspaceLock":       cfg.WorkspaceLock,
		"executionMode":       cfg.ExecutionMode,
		"autoApproveWeb":      cfg.AutoApproveWeb,
		"uiTheme":             cfg.UITheme,
		"projects":            snap.Projects,
	})
}

func (a *Server) handleProjectOpenFolder(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		ID   string `json:"id"`
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	dir := strings.TrimSpace(body.Path)
	if dir == "" && strings.TrimSpace(body.ID) != "" {
		snap := a.projects.snapshot()
		for _, p := range snap.Projects {
			if p.ID == strings.TrimSpace(body.ID) {
				dir = p.Path
				break
			}
		}
	}
	if dir == "" {
		http.Error(w, "project has no bound local folder", http.StatusBadRequest)
		return
	}
	if err := media.OpenLocalFile(dir, false); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"ok": true, "path": dir})
}

// handleProjectDiscover scans up to depth 2 inside AllowedRoots for real project folders
// (repos with .git / go.mod / package.json / pyproject.toml / Cargo.toml / README.md) for 1-click import.
func (a *Server) handleProjectDiscover(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	cfg := a.cfgMgr.Get()
	snap := a.projects.snapshot()
	added := make(map[string]bool)
	for _, p := range snap.Projects {
		if p.Path != "" {
			added[strings.ToLower(filepath.Clean(p.Path))] = true
		}
	}

	skipNames := map[string]bool{
		"appdata": true, "node_modules": true, ".git": true, ".venv": true, "venv": true,
		"windows": true, "program files": true, "program files (x86)": true, "programdata": true,
		"downloads": true, "music": true, "videos": true, "pictures": true, "favorites": true,
		"links": true, "contacts": true, "searches": true, "saved games": true, "onedrive": true,
		"ntuser.dat": true, "intelgraphicsprofiles": true, "scoop": true, "go": true,
	}
	markers := []string{".git", "go.mod", "package.json", "pyproject.toml", "Cargo.toml", "pom.xml", "CMakeLists.txt", "README.md"}

	type candidate struct {
		Name         string   `json:"name"`
		Path         string   `json:"path"`
		Markers      []string `json:"markers"`
		AlreadyAdded bool     `json:"alreadyAdded"`
	}
	seen := make(map[string]bool)
	results := make([]candidate, 0, 24)

	checkDir := func(dir string) []string {
		found := make([]string, 0, 3)
		for _, m := range markers {
			if _, err := os.Stat(filepath.Join(dir, m)); err == nil {
				found = append(found, m)
			}
		}
		return found
	}

	var scan func(dir string, depth int)
	scan = func(dir string, depth int) {
		if len(results) >= 36 || depth > 2 {
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, ent := range entries {
			if !ent.IsDir() {
				continue
			}
			name := ent.Name()
			low := strings.ToLower(name)
			if strings.HasPrefix(name, ".") || skipNames[low] {
				continue
			}
			full := filepath.Clean(filepath.Join(dir, name))
			key := strings.ToLower(full)
			if seen[key] {
				continue
			}
			m := checkDir(full)
			if len(m) > 0 {
				seen[key] = true
				results = append(results, candidate{
					Name:         name,
					Path:         full,
					Markers:      m,
					AlreadyAdded: added[key],
				})
				continue
			}
			if depth < 2 {
				scan(full, depth+1)
			}
		}
	}

	for _, root := range cfg.AllowedRoots {
		if root != "" {
			scan(root, 1)
		}
	}

	sort.Slice(results, func(i, j int) bool {
		if results[i].AlreadyAdded != results[j].AlreadyAdded {
			return !results[i].AlreadyAdded
		}
		return strings.ToLower(results[i].Name) < strings.ToLower(results[j].Name)
	})

	writeJSON(w, map[string]any{"ok": true, "candidates": results})
}

// handleProjectPickFolder opens a native Windows FolderBrowserDialog ONLY on explicit user click.
func (a *Server) handleProjectPickFolder(w http.ResponseWriter, r *http.Request) {
	setExtCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "POST required", http.StatusMethodNotAllowed)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	picked, err := pickFolderNative(ctx)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if picked == "" {
		writeJSON(w, map[string]any{"ok": false, "cancelled": true})
		return
	}
	writeJSON(w, map[string]any{"ok": true, "path": picked, "name": filepath.Base(picked)})
}
