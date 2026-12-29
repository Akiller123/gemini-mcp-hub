package mcp

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestBrowserKeepsFailureAndReview(t *testing.T) {
	for _, failed := range []bool{true, false} {
		row := map[string]any{"action": "screenshot", "step": 2, "review_needed": true, "dom_audit": map[string]any{"issues": []any{"horizontal_overflow"}, "url": strings.Repeat("x", 5000)}}
		data := map[string]any{"target_id": "tab", "ok": !failed, "next": "inspect first", "results": []any{map[string]any{"action": "get_text", "text": strings.Repeat("大", 6000)}, row}}
		if failed {
			row["action"] = "assert_text"
			row["ok"] = false
			row["actual"] = "0"
			row["expected"] = "1"
			data["failed_step"] = 2
			data["failed_action"] = "assert_text"
		}
		raw, _ := json.Marshal(data)
		for _, limit := range []int{500, 1000, 7000} {
			out, ok := compactJobOutput("browser_control", string(raw), limit)
			var got map[string]any
			if !ok || utf8.RuneCountInString(out) > limit || json.Unmarshal([]byte(out), &got) != nil || got["ok"] != !failed || got["target_id"] != "tab" || got["truncated"] != true || !strings.Contains(out, "horizontal_overflow") {
				t.Fatal(limit, out)
			}
			if failed && (got["failed_step"] != float64(2) || !strings.Contains(out, `"actual":"0"`) || !strings.Contains(out, `"expected":"1"`)) {
				t.Fatal(out)
			}
		}
	}
}
