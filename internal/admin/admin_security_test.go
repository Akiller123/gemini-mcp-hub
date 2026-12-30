package admin

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/logger"
	"gemini-mcp-hub/internal/mcp"
	"gemini-mcp-hub/internal/security"
)

func TestIsAllowedAdminOrigin(t *testing.T) {
	cases := []struct {
		name   string
		method string
		origin string
		site   string
		ref    string
		want   bool
	}{
		{"same origin post", http.MethodPost, "http://127.0.0.1:28791", "", "", true},
		{"extension fetch", http.MethodPost, "chrome-extension://abcdefghijklmnop", "", "", true},
		{"cross-site post", http.MethodPost, "https://evil.example", "", "", false},
		{"null origin", http.MethodPost, "null", "", "", false},
		{"prefix lookalike", http.MethodPost, "http://127.0.0.1.evil.example", "", "", false},
		{"cross-site form post", http.MethodPost, "", "cross-site", "https://evil.example/x", false},
		{"cross-site get navigation", http.MethodGet, "", "cross-site", "https://gemini.google.com/", true},
		{"iframe get from extension", http.MethodGet, "", "cross-site", "", true},
		{"same-origin post no origin", http.MethodPost, "", "same-origin", "http://127.0.0.1:28791/", true},
		{"non-browser post", http.MethodPost, "", "", "", true},
		{"referer mismatch", http.MethodPost, "", "", "https://evil.example/", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, "http://127.0.0.1:28791/api/policy", nil)
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			if tc.site != "" {
				r.Header.Set("Sec-Fetch-Site", tc.site)
			}
			if tc.ref != "" {
				r.Header.Set("Referer", tc.ref)
			}
			if got := isAllowedAdminOrigin(r); got != tc.want {
				t.Fatalf("isAllowedAdminOrigin=%v want %v", got, tc.want)
			}
		})
	}
}

func TestAdminRejectsCrossOriginPolicyChange(t *testing.T) {
	dir := t.TempDir()
	cfgMgr, err := config.Load(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	log, err := logger.New(dir, "ERROR", 1, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(log.Close)
	guard := security.NewGuard(cfgMgr)
	mcpSrv := mcp.NewServer(cfgMgr, log, guard)
	defer mcpSrv.Close()
	srv := New(cfgMgr, log, guard, mcpSrv, nil, nil, nil)
	h := srv.Handler()

	post := func(origin, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:28791/api/policy", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec
	}

	if rec := post("https://evil.example", `{"workspaceLock":false,"readOnlyMode":false}`); rec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin policy change: got %d want 403", rec.Code)
	}
	if rec := post("http://127.0.0.1:28791", `{"workspaceLock":false}`); rec.Code != http.StatusOK {
		t.Fatalf("same-origin policy change: got %d want 200 (%s)", rec.Code, rec.Body.String())
	}

	// Relay endpoint rejects insecure http:// URLs
	rRelay := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:28791/api/relay", strings.NewReader(`{"relayBaseUrl":"http://evil.example","relayAdminToken":"tok"}`))
	rRelay.Header.Set("Origin", "http://127.0.0.1:28791")
	recRelay := httptest.NewRecorder()
	h.ServeHTTP(recRelay, rRelay)
	if recRelay.Code != http.StatusBadRequest {
		t.Fatalf("http relay URL should be rejected with 400, got %d", recRelay.Code)
	}
}
