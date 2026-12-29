package admin

import (
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// One explicitly paired document. Only the extension receives the private key.
// The workbench sends the public binding and current sequence with each message.
type webChat struct {
	mu            sync.Mutex
	session       *chatLink
	lastExtension time.Time
}

type chatLink struct {
	ID                string    `json:"id"`
	Label             string    `json:"label"`
	Turns             []webTurn `json:"turns"`
	Seq               int       `json:"seq"`
	key, origin, root string
	seen, deadline    time.Time
	revision          string
	Usage             map[string]int `json:"usage,omitempty"`
	UsageAt           int64          `json:"usageAt,omitempty"`
}

type webTurn struct {
	Text  string `json:"text"`
	Mode  string `json:"mode"`
	State string `json:"state"`
	Reply string `json:"reply,omitempty"`
	Error string `json:"error,omitempty"`
}

func (t webTurn) busy() bool {
	return t.State != "done" && t.State != "error"
}

func (c *webChat) exchange(w http.ResponseWriter, r *http.Request, root string, ext bool) {
	var req struct {
		Action, Root, ID, Key, Label, Text, Mode, State, Reply, Error string
		Seq                                                           int
		Usage                                                         map[string]int
	}
	if r.Method == "POST" {
		if json.NewDecoder(io.LimitReader(r.Body, 512<<10)).Decode(&req) != nil || req.Action == "" {
			http.Error(w, "请求无效", 400)
			return
		}
	}
	if root == "" || (ext && req.Root != root) {
		http.Error(w, "工作区已切换", 409)
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	s := c.session
	if s != nil && (s.root != root || now.Sub(s.seen) > 2*time.Minute) {
		c.session = nil
		s = nil
	}
	var t *webTurn
	if s != nil && len(s.Turns) > 0 {
		t = &s.Turns[len(s.Turns)-1]
		if t.busy() && now.After(s.deadline) {
			t.State = "error"
			s.revision = rand.Text()
			t.Error = "网页响应超时，请先核对 Gemini，不会自动重发"
		}
	}
	reject := func(msg string) { http.Error(w, msg, http.StatusConflict) }
	ok := map[string]any{"ok": true}
	if ext {
		origin := r.Header.Get("Origin")
		if req.Action == "bind" {
			if s != nil {
				reject("已有网页连接，请先在工作台断开")
				return
			}
			if len(req.Label) > 450 {
				http.Error(w, "标题过长", 400)
				return
			}
			s = &chatLink{ID: rand.Text(), key: rand.Text(), origin: origin, root: root, seen: now, Label: req.Label, Turns: []webTurn{}}
			c.session = s
			s.revision = rand.Text()
			writeJSON(w, map[string]string{"key": s.key})
			return
		}
		if s == nil || req.Key != s.key || s.origin != origin {
			reject("连接已失效")
			return
		}
		s.seen = now
		switch req.Action {
		case "close":
			c.session = nil
		case "poll":
			if len(req.Usage) > 0 {
				valid := map[string]int{}
				for _, k := range []string{"five", "week"} {
					if v, ok := req.Usage[k]; ok && v >= 0 && v <= 100 {
						valid[k] = v
					}
				}
				if len(valid) > 0 {
					s.Usage = valid
					s.UsageAt = now.UnixMilli()
					s.revision = rand.Text()
				}
			}
			if t != nil && t.State == "queued" {
				// A lost response must never cause a second click.
				t.State = "preparing"
				s.revision = rand.Text()
				ok["job"] = map[string]any{"seq": s.Seq, "text": t.Text, "mode": t.Mode}
			}
		case "update":
			if req.Seq != s.Seq || t == nil || !t.busy() {
				reject("消息已过期")
				return
			}
			if len(req.Reply) > 160000 || len(req.Error) > 1000 {
				http.Error(w, "回复过长", 400)
				return
			}
			switch req.State {
			case "clicking":
				if t.State != "preparing" {
					reject("已处理发送请求")
					return
				}
			case "sent":
				if t.State != "clicking" {
					reject("发送状态不符")
					return
				}
			case "reply", "done":
				if (t.State != "sent" && t.State != "reply") || strings.TrimSpace(req.Reply) == "" {
					reject("等待发送确认")
					return
				}
				t.Reply = req.Reply
			case "error":
				t.Error = req.Error
			default:
				reject("未知状态")
				return
			}
			t.State = req.State
			s.revision = rand.Text()
			if t.State == "sent" || t.State == "reply" {
				s.deadline = now.Add(30 * time.Minute)
			}
		default:
			reject("无效操作")
			return
		}
		writeJSON(w, ok)
		return
	}
	if r.Method == "GET" {
		rev := "none"
		if s != nil {
			rev = s.revision
		}
		res := map[string]any{"revision": rev, "online": s != nil && now.Sub(s.seen) < 15*time.Second}
		res["extension"] = now.Sub(c.lastExtension) < 15*time.Second
		if r.URL.Query().Get("since") == rev {
			res["unchanged"] = true
		} else {
			res["link"] = s
		}
		writeJSON(w, res)
		return
	}
	if s == nil || req.ID != s.ID {
		reject("网页连接已变化，请重新确认")
		return
	}
	switch req.Action {
	case "close":
		c.session = nil
	case "send":
		if req.Seq != s.Seq || (t != nil && t.busy()) {
			reject("消息已提交，请等待网页回复")
			return
		}
		if now.Sub(s.seen) >= 15*time.Second {
			reject("请唤醒已连接的 Gemini 标签页")
			return
		}
		if len(req.Text) > 48000 || strings.TrimSpace(req.Text) == "" || (req.Mode != "chat" && req.Mode != "task") {
			http.Error(w, "消息为空、过长或模式不正确", 400)
			return
		}
		s.Seq++
		s.revision = rand.Text()
		s.Turns = append(s.Turns, webTurn{Text: req.Text, Mode: req.Mode, State: "queued"})
		if len(s.Turns) > 16 {
			s.Turns = s.Turns[1:]
		}
		s.deadline = now.Add(40 * time.Second)
	default:
		reject("无效操作")
		return
	}
	writeJSON(w, ok)
}
