package mcp

import (
	"encoding/json"
	"unicode/utf8"
)

// Only receive redacted JSON. Keep the failing step and its evidence even
// when an earlier page dump or screenshot audit takes up the output budget.
func compactBrowserOutput(text string, limit int) (string, bool) {
	var data map[string]any
	if json.Unmarshal([]byte(text), &data) != nil || data == nil {
		return "", false
	}
	rows, _ := data["results"].([]any)
	if len(rows) == 0 && data["action"] == nil {
		return "", false
	}
	data["truncated"] = true
	fit := func(v any) (string, bool) {
		raw, err := json.Marshal(v)
		return string(raw), err == nil && utf8.RuneCount(raw) <= limit
	}
	if s, ok := fit(data); ok {
		return s, true
	}
	if len(rows) == 0 {
		rows = []any{data}
	}
	var focus map[string]any
	var checks []any
	for _, row := range rows {
		m, ok := row.(map[string]any)
		if !ok {
			continue
		}
		if m["action"] == "assert_text" || m["action"] == "dom_audit" || m["review_needed"] == true || m["error"] != nil {
			checks = append(checks, m)
		}
	}
	if len(checks) > 0 {
		focus = checks[len(checks)-1].(map[string]any)
	} else {
		focus, _ = rows[len(rows)-1].(map[string]any)
	}
	if data["failed_step"] != nil {
		focus, _ = rows[len(rows)-1].(map[string]any)
	}
	if data["results"] != nil && len(checks) > 0 {
		data["results"] = checks
		if s, ok := fit(data); ok {
			return s, true
		}
	}
	out := map[string]any{"truncated": true}
	copyFields := func(dst, src map[string]any, keys ...string) {
		for _, key := range keys {
			if val, found := src[key]; found {
				dst[key] = val
			}
		}
	}
	copyFields(out, data, "ok", "action", "failed_step", "failed_action", "completed_steps", "target_id", "review_needed", "review_steps", "next")
	step := map[string]any{}
	copyFields(step, focus, "step", "action", "ok", "error", "selector", "expected", "actual", "state", "review_needed", "next")
	if out["next"] != nil {
		delete(step, "next")
	}
	if audit, ok := focus["dom_audit"].(map[string]any); ok {
		copyFields(step, audit, "issues", "design_review", "viewport", "console_errors", "broken_images", "right_edge_clipped")
	}
	out["focus_step"] = step
	if s, ok := fit(out); ok {
		return s, true
	}
	for _, k := range []string{"broken_images", "right_edge_clipped", "console_errors", "design_review"} {
		if a, ok := step[k].([]any); ok && len(a) > 1 {
			step[k] = a[:1]
		}
	}
	for _, n := range []int{240, 100, 40} {
		for _, m := range []map[string]any{step, out} {
			for k, v := range m {
				if s, ok := v.(string); ok && k != "target_id" && utf8.RuneCountInString(s) > n {
					m[k] = string([]rune(s)[:n]) + "…"
				}
			}
		}
		if s, ok := fit(out); ok {
			return s, true
		}
		delete(step, "console_errors")
		delete(step, "broken_images")
		delete(step, "right_edge_clipped")
		delete(step, "design_review")
	}
	delete(out, "focus_step")
	if s, ok := fit(out); ok {
		return s, true
	}
	minimal := map[string]any{"truncated": true}
	copyFields(minimal, data, "ok", "failed_step", "failed_action")
	return fit(minimal)
}
