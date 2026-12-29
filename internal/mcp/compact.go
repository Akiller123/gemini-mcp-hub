package mcp

import (
	"encoding/json"
	"unicode/utf8"
)

// Preserve job handles, failure details and next_call when a verbose command
// or a batch exceeds the response budget. Only operate on redacted text.
func compactJobOutput(name, text string, limit int) (string, bool) {
	switch name {
	case "browser_control":
		return compactBrowserOutput(text, limit)
	case "run_shell", "run_script", "job_status", "run_pipeline", "edit_and_verify":
	default:
		return "", false
	}
	var data map[string]any
	if json.Unmarshal([]byte(text), &data) != nil || data == nil {
		return "", false
	}
	data["truncated"] = true
	for _, cap := range []int{1200, 300, 80, 0} {
		shortenJobOutput(data, cap)
		raw, err := json.Marshal(data)
		if err == nil && utf8.RuneCount(raw) <= limit {
			return string(raw), true
		}
	}
	// Under a very small budget prioritize the verdict and recovery handle.
	for _, key := range []string{"results", "hint", "cwd", "path", "label", "difference"} {
		delete(data, key)
		raw, err := json.Marshal(data)
		if err == nil && utf8.RuneCount(raw) <= limit {
			return string(raw), true
		}
	}
	return "", false
}

func shortenJobOutput(data map[string]any, limit int) {
	for _, k := range []string{"stdout", "stderr", "output"} {
		v, ok := data[k].(string)
		if !ok || utf8.RuneCountInString(v) <= limit {
			continue
		}
		if limit == 0 {
			delete(data, k)
			continue
		}
		r := []rune(v)
		data[k] = string(r[:limit/2]) + "…" + string(r[len(r)-limit/2:])
	}
	if verify, ok := data["verify"].(map[string]any); ok {
		shortenJobOutput(verify, limit)
	}
	for _, key := range []string{"jobs", "results"} {
		rows, _ := data[key].([]any)
		for _, row := range rows {
			if m, ok := row.(map[string]any); ok {
				shortenJobOutput(m, limit)
				if limit == 0 && key == "jobs" {
					for _, field := range []string{"cwd", "hint", "next_call", "label", "difference"} {
						delete(m, field)
					}
				}
			}
		}
	}
}
