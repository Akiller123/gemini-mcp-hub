package media

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"
)

// Local-only preview. It has a different origin from the dashboard and
// never creates a gallery entry or publishes a link to the relay.
func (s *Store) WorkbenchPreview(path string) (string, error) {
	ext := strings.ToLower(filepath.Ext(path))
	if ext != ".html" && ext != ".htm" {
		return "", errors.New("HTML required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cfg := s.cfgMgr.Get()
	ws := cfg.DefaultWorkspaceDir
	rel, err := filepath.Rel(ws, path)
	if err != nil || !filepath.IsLocal(rel) {
		if rWS, errW := filepath.EvalSymlinks(ws); errW == nil {
			if rPath, errP := filepath.EvalSymlinks(path); errP == nil {
				rel, err = filepath.Rel(rWS, rPath)
			}
		}
	}
	if err != nil || !filepath.IsLocal(rel) {
		return "", errors.New("outside active workspace")
	}
	const key = "workbench"
	if old := s.apps[key]; old != nil && old.entry == path {
		return old.address, nil
	}
	s.stopAppLocked(key)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	host := ln.Addr().String()
	prefix := "/local/" + randomToken() + "/"
	item := &Item{Path: path, FileName: filepath.Base(path)}
	addr := "http://" + host + prefix + url.PathEscape(item.FileName)
	srv := &http.Server{ReadHeaderTimeout: 4 * time.Second, IdleTimeout: 60 * time.Second}
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != host || !strings.HasPrefix(r.URL.Path, prefix) || (r.Method != "GET" && r.Method != "HEAD") || s.cfgMgr.Get().DefaultWorkspaceDir != ws {
			http.NotFound(w, r)
			return
		}
		s.serveAppResource(w, r, item, strings.TrimPrefix(r.URL.Path, prefix), fmt.Sprintf("http://127.0.0.1:%d", cfg.AdminPort))
	})
	s.apps[key] = &localApp{server: srv, address: addr, entry: path}
	go func() { _ = srv.Serve(ln) }()
	return addr, nil
}
