package tools

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"gemini-mcp-hub/internal/mcp"
)

func assertBrowserText(ctx context.Context, eval func(string) (any, error), step map[string]any) (map[string]any, string, error) {
	sel := strings.TrimSpace(strArg(step, "selector", ""))
	expected, ok := step["expected"].(string)
	if sel == "" || !ok {
		return nil, "", errors.New("assert_text needs selector and expected (string); inspect the page with annotate first")
	}
	quoted, _ := json.Marshal(sel)
	expression := `(() => {
      const el = document.querySelector(` + string(quoted) + `);
      if (!el) return {state:"missing"};
      if (!el.getClientRects().length || (el.checkVisibility && !el.checkVisibility({opacityProperty:true,visibilityProperty:true}))) return {state:"hidden"};
      if (el.matches('input[type=password]')) return {state:"protected"};
      const text = el.matches('input,textarea') ? el.value : el.innerText;
      return typeof text === 'string' ? {state:"visible", text} : {state:"no_text"};
    })()`
	wait := min(5000, max(0, intArg(step, "wait_ms", 1500)))
	deadline := time.Now().Add(time.Duration(wait) * time.Millisecond)
	normalize := func(s string) string { return strings.Join(strings.Fields(s), " ") }
	want := normalize(expected)
	for {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
		val, err := eval(expression)
		if err != nil {
			return nil, "", err
		}
		node, _ := val.(map[string]any)
		state := strArg(node, "state", "unknown")
		actual, hasText := node["text"].(string)
		pass := state == "visible" && hasText && normalize(actual) == want
		if pass || state == "protected" || !time.Now().Before(deadline) {
			out := map[string]any{"action": "assert_text", "ok": pass, "selector": sel, "state": state}
			if state != "protected" {
				out["expected"] = truncateHeadRunes(want, 240, "…")
				out["actual"] = truncateHeadRunes(normalize(actual), 240, "…")
			}
			if !pass {
				out["next"] = "Inspect the selector and event handler, correct the cause, then repeat the original assertion. Do not change the expected result to make it pass."
			}
			return out, "", nil
		}
		select {
		case <-ctx.Done():
			return nil, "", ctx.Err()
		case <-time.After(min(100*time.Millisecond, time.Until(deadline))):
		}
	}
}

func flagAudit(result map[string]any, strict bool) {
	audit, _ := result["dom_audit"].(map[string]any)
	passed := audit["ok"] == true
	if strict {
		result["ok"] = passed
	}
	if hints, ok := audit["design_review"].([]any); ok && len(hints) > 0 {
		result["review_needed"] = true
		result["next"] = "Review dom_audit.design_review against the actual screenshot. Simplify only when it helps the main task. These are design suggestions."
	}
	if !passed {
		result["review_needed"] = true
		result["next"] = "Inspect dom_audit.issues, broken_images, right_edge_clipped and console_errors. Fix the cause and rerun dom_audit at the same viewport. If unavailable, retry the check."
	}
}

func batchFailure(id string, steps []map[string]any, reason string) *mcp.ToolResult {
	return mcp.JSONResult(map[string]any{"ok": false, "target_id": id, "failed_step": len(steps), "failed_action": steps[len(steps)-1]["action"], "next": reason, "results": steps, "recovery": "Inspect the failed step and page state. Later steps did not run. After a fix, reload changed files and repeat the failed check without duplicating earlier writes."})
}

// Record only explicit checks performed by the browser tool. Arbitrary
// eval_js results, screenshots and successful navigation are not assertions.
func browserEvidence(result *mcp.ToolResult, rows []map[string]any) *mcp.ToolResult {
	if !result.IsError {
		for _, row := range rows {
			action, _ := row["action"].(string)
			if action == "dom_audit" || action == "screenshot" {
				audit, _ := row["dom_audit"].(map[string]any)
				if audit["ok"] == true && audit["ready"] == true {
					result.PageChecks = append(result.PageChecks, mcp.PageCheck{URL: strArg(audit, "url", ""), LoadedAt: int64(floatArg(audit, "loaded_at_ms", 0)), Screenshot: action == "screenshot"})
				}
			}
			if row["ok"] != true {
				continue
			}
			switch row["action"] {
			case "assert_text":
				result.BrowserAssertions++
			case "dom_audit":
				result.BrowserAudits++
			}
		}
	}
	return result
}
