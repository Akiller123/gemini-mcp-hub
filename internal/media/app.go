package media

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// A separate loopback origin for each local HTML app keeps its scripts and
// browser storage apart from the Hub dashboard and other preview applications.
type localApp struct {
	server  *http.Server
	address string
	entry   string
}

// Match the final page after the preview redirect. A path suffix alone
// cannot distinguish two projects whose entry points are both index.html.
func (s *Store) PreviewEntry(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.User != nil {
		return ""
	}
	u.RawQuery = ""
	u.ForceQuery = false
	u.Fragment = ""
	u.RawFragment = ""
	s.mu.Lock()
	defer s.mu.Unlock()
	for token, app := range s.apps {
		if item := s.items[token]; item != nil && app.address == u.String() {
			return item.Path
		}
	}
	return ""
}

func (s *Store) stopAppLocked(token string) {
	if app := s.apps[token]; app != nil {
		delete(s.apps, token)
		go app.server.Close()
	}
}
func (s *Store) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key := range s.apps {
		s.stopAppLocked(key)
	}
}

func (s *Store) appAddress(item *Item) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneExpiredLocked(time.Now())
	if cur := s.items[item.Token]; cur == nil || cur.Path != item.Path {
		return "", errors.New("preview expired")
	}
	if app := s.apps[item.Token]; app != nil {
		return app.address, nil
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	host := ln.Addr().String()
	prefix := "/v/" + item.Token + "/"
	address := "http://" + host + prefix + url.PathEscape(item.FileName)
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != host || !strings.HasPrefix(r.URL.Path, prefix) || (r.Method != "GET" && r.Method != "HEAD") {
			http.NotFound(w, r)
			return
		}
		current, ok := s.Get(item.Token)
		if !ok || current.Path != item.Path {
			http.NotFound(w, r)
			return
		}
		rel := strings.TrimPrefix(r.URL.Path, prefix)
		s.serveAppResource(w, r, current, rel, "'none'")
	})
	s.apps[item.Token] = &localApp{server: server, address: address}
	go func() { _ = server.Serve(ln) }()
	return address, nil
}

// Serve only the chosen entry and static web assets below its directory.
// There is no directory listing, proxy, admin endpoint or filesystem API here.
var assetTypes = map[string]string{
	".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8", ".png": "image/png", ".webp": "image/webp",
	".jpeg": "image/jpeg", ".jpg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml",
	".avif": "image/avif", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff",
	".ttf": "font/ttf", ".otf": "font/otf", ".mp3": "audio/mpeg", ".mp4": "video/mp4", ".webm": "video/webm",
}

func (s *Store) serveAppResource(w http.ResponseWriter, r *http.Request, item *Item, rel, ancestors string) {
	if !filepath.IsLocal(rel) || strings.ContainsAny(rel, "\\:") {
		http.NotFound(w, r)
		return
	}
	for _, part := range strings.Split(rel, "/") {
		if part == "" || strings.HasPrefix(part, ".") {
			http.NotFound(w, r)
			return
		}
	}
	mime := assetTypes[strings.ToLower(filepath.Ext(rel))]
	if rel == item.FileName {
		mime = "text/html; charset=utf-8"
	}
	if mime == "" {
		http.NotFound(w, r)
		return
	}
	entry, err := s.guard.ResolvePath(item.Path, false)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	dir := filepath.Dir(entry)
	if _, err = s.guard.ResolvePath(filepath.Join(dir, rel), false); err != nil {
		http.NotFound(w, r)
		return
	}
	f, err := os.OpenInRoot(dir, filepath.FromSlash(rel))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	stat, err := f.Stat()
	if err != nil || !stat.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; frame-ancestors "+ancestors+"; form-action 'self'; worker-src 'none'")
	http.ServeContent(w, r, stat.Name(), stat.ModTime(), f)
}

func (s *Store) serveApp(w http.ResponseWriter, r *http.Request, item *Item) {
	cfg := s.cfgMgr.Get()
	peer, _, _ := net.SplitHostPort(r.RemoteAddr)
	if item.Kind != "html" || !net.ParseIP(peer).IsLoopback() || !isLoopbackRequest(r) || r.Host != fmt.Sprintf("127.0.0.1:%d", cfg.AdminPort) {
		http.NotFound(w, r)
		return
	}
	address, err := s.appAddress(item)
	if err != nil {
		http.Error(w, "本机预览启动失败，请从作品详情选择系统打开", http.StatusServiceUnavailable)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	http.Redirect(w, r, address, http.StatusTemporaryRedirect)
}
