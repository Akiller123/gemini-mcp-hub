package tools

import (
	"path/filepath"
	"strings"
	"time"

	"gemini-mcp-hub/internal/mcp"
)

type webProof struct {
	entry  string
	shot   bool
	loaded int64
}

func (b *Bundle) observedPages(result *mcp.ToolResult) []webProof {
	if b.media == nil || result == nil || result.IsError {
		return nil
	}
	var checks []webProof
	for _, check := range result.PageChecks {
		if path := b.media.PreviewEntry(check.URL); path != "" {
			checks = append(checks, webProof{path, check.Screenshot, check.LoadedAt})
		}
	}
	return checks
}

func (e *progressEntry) recordPages(checks []webProof) {
	for _, c := range checks {
		if c.loaded <= e.lastEditMS {
			continue
		}
		if len(e.pages) >= 24 {
			e.pages = e.pages[1:]
		}
		e.pages = append(e.pages, c)
	}
}

func anyPhrase(text string, terms ...string) bool {
	for _, term := range terms {
		if strings.Contains(text, term) {
			return true
		}
	}
	return false
}

// Require evidence only for an explicit claim. Ordinary HTML work and
// non-browser tests do not promise that a visual inspection was performed.
func browserClaim(title string) (bool, bool) {
	t := strings.ToLower(title)
	check := anyPhrase(t, "自检", "验收", "测试", "检查", "验证", "核验", "审查", "复测", "test", "verify", "check", "audit", "review", "validat")
	visual := anyPhrase(t, "视觉", "截图", "visual", "screenshot")
	return check && (visual || anyPhrase(t, "浏览器", "实机", "网页预览", "browser", "dom_audit", "页面布局")), visual
}

func isHTMLPath(path string) bool {
	ext := strings.ToLower(filepath.Ext(path))
	return ext == ".html" || ext == ".htm"
}

func (e *progressEntry) checkWebClaim(output, resolved string) bool {
	st := e.state
	st.VerificationPending = false
	if st.Status != "reported" || st.DeliveryError != "" || resolved == "" {
		return false
	}
	if !isHTMLPath(output) {
		return false
	}
	var audited, shot bool
	for _, c := range e.pages {
		if !strings.EqualFold(filepath.Clean(c.entry), filepath.Clean(resolved)) {
			continue
		}
		if c.shot {
			shot = true
		} else {
			audited = true
		}
	}
	for i, step := range st.Steps {
		check, visual := browserClaim(step.Title)
		if step.Status != "done" || !check || (audited && (!visual || shot)) {
			continue
		}
		st.Steps[i].Status = "in_progress"
		st.VerificationPending = true
	}
	if !st.VerificationPending {
		return false
	}
	st.Status = "running"
	st.Focus = "待复测 · 当前网页缺少对应的浏览器验证记录"
	e.nextStep = "打开本次交付的网页预览，检查页面和截图，修复后复测"
	return true
}

func firstUnfinished(steps []ProgressStep) string {
	for _, status := range []string{"in_progress", "pending", "failed"} {
		for _, step := range steps {
			if step.Status == status {
				return step.Title
			}
		}
	}
	return ""
}

func (e *progressEntry) noteEdit() {
	e.pages = nil
	e.lastEditMS = time.Now().UnixMilli()
}
