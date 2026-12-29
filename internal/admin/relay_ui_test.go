package admin

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/logger"
	"gemini-mcp-hub/internal/mcp"
	"gemini-mcp-hub/internal/security"
	"gemini-mcp-hub/internal/tunnel"
)

func TestRelayConfigUIAndStatusFlow(t *testing.T) {
	dir := t.TempDir()
	cfgMgr, err := config.Load(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	log, err := logger.New(filepath.Join(dir, "logs"), "info", 5, 2, false)
	if err != nil {
		t.Fatalf("logger.New: %v", err)
	}
	defer log.Close()

	guard := security.NewGuard(cfgMgr)
	mcpSrv := mcp.NewServer(cfgMgr, log, guard)
	defer mcpSrv.Close()
	tun := tunnel.New(cfgMgr, log)
	srv := New(cfgMgr, log, guard, mcpSrv, tun, nil, nil)
	h := srv.Handler()

	// 1. Dashboard HTML includes Cloudflare relay configuration inputs and handlers
	reqUI := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:28791/", nil)
	recUI := httptest.NewRecorder()
	h.ServeHTTP(recUI, reqUI)
	if recUI.Code != http.StatusOK {
		t.Fatalf("GET / status=%d", recUI.Code)
	}
	html := recUI.Body.String()
	for _, needle := range []string{"relayUrlInput", "relayTokenInput", "saveRelayConfig()", "openRelayConfig()"} {
		if !strings.Contains(html, needle) {
			t.Fatalf("dashboard HTML missing %q", needle)
		}
	}

	// 2. Initial /api/status reports unconfigured relay
	reqSt := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:28791/api/status", nil)
	recSt := httptest.NewRecorder()
	h.ServeHTTP(recSt, reqSt)
	var st1 map[string]any
	if err := json.Unmarshal(recSt.Body.Bytes(), &st1); err != nil {
		t.Fatalf("decode status1: %v", err)
	}
	if st1["relayConfigured"] != false || st1["relayTokenSet"] != false {
		t.Fatalf("expected unconfigured relay, got configured=%v tokenSet=%v", st1["relayConfigured"], st1["relayTokenSet"])
	}

	// 3. POST /api/relay saves URL & token, and /api/status reflects configured without leaking plaintext token
	body := bytes.NewBufferString(`{"relayBaseUrl":"gemini-mcp-relay.demo.workers.dev/ignored","relayAdminToken":"my-secret-pass-99"}`)
	reqPost := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:28791/api/relay", body)
	reqPost.Header.Set("Content-Type", "application/json")
	recPost := httptest.NewRecorder()
	h.ServeHTTP(recPost, reqPost)
	if recPost.Code != http.StatusOK {
		t.Fatalf("POST /api/relay status=%d body=%s", recPost.Code, recPost.Body.String())
	}

	reqSt2 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:28791/api/status", nil)
	recSt2 := httptest.NewRecorder()
	h.ServeHTTP(recSt2, reqSt2)
	if strings.Contains(recSt2.Body.String(), "my-secret-pass-99") {
		t.Fatalf("/api/status leaked plaintext relayAdminToken!")
	}
	var st2 map[string]any
	if err := json.Unmarshal(recSt2.Body.Bytes(), &st2); err != nil {
		t.Fatalf("decode status2: %v", err)
	}
	if st2["relayConfigured"] != true || st2["relayTokenSet"] != true {
		t.Fatalf("expected configured relay, got configured=%v tokenSet=%v", st2["relayConfigured"], st2["relayTokenSet"])
	}
	if st2["relayBaseUrl"] != "https://gemini-mcp-relay.demo.workers.dev" {
		t.Fatalf("unexpected normalized relayBaseUrl: %v", st2["relayBaseUrl"])
	}
}
