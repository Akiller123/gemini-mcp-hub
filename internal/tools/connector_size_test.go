package tools

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"gemini-mcp-hub/internal/config"
)

func TestConnectorSize(t *testing.T) {
	b, _ := reliabilityHub(t)
	const dir = "D:/Workspace/Example"
	if err := b.cfgMgr.Update(func(c *config.Config) { c.DefaultWorkspaceDir = dir; c.ExecutionMode = "balanced" }); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"initialize", "tools/list"} {
		data, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": map[string]any{}})
		req := httptest.NewRequest("POST", b.cfgMgr.Get().SecretPath, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		b.server.Handler().ServeHTTP(w, req)
		var res struct {
			Result struct {
				Tools        []json.RawMessage
				Instructions string
			}
		}
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || w.Code != 200 {
			t.Fatal(w.Code, err)
		}
		if strings.Count(w.Body.String(), dir) != 1 {
			t.Fatal("workspace missing or duplicated")
		}
		if method == "initialize" && (!strings.Contains(res.Result.Instructions, "expected_json") || !strings.Contains(res.Result.Instructions, "job_status")) {
			t.Fatal("missing routing")
		}
		if method == "tools/list" && (!strings.Contains(w.Body.String(), "expected_json") || len(res.Result.Tools) == 0) {
			t.Fatal("missing script check")
		}
		t.Log(method, w.Body.Len(), len(res.Result.Tools), len(res.Result.Instructions), strings.Count(w.Body.String(), dir))
	}
}
