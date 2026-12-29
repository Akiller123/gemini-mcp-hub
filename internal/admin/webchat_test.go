package admin

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestChatDelivery(t *testing.T) {
	var chat webChat
	root := "first"
	origin := "chrome-extension://fixture"
	request := func(ext bool, method string, body map[string]any, code int) string {
		t.Helper()
		b, _ := json.Marshal(body)
		r := httptest.NewRequest(method, "/api/workbench/chat", strings.NewReader(string(b)))
		if ext {
			r.Header.Set("Origin", origin)
		}
		w := httptest.NewRecorder()
		chat.exchange(w, r, root, ext)
		if w.Code != code {
			t.Fatalf("want %d got %d: %s", code, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	bind := map[string]any{"action": "bind", "root": root}
	request(true, "POST", bind, 200)
	request(true, "POST", bind, 409)
	s := chat.session
	initial := request(false, "GET", nil, 200)
	if strings.Contains(initial, s.key) || !strings.Contains(initial, s.ID) {
		t.Fatal("link scope")
	}
	send := map[string]any{"action": "send", "id": s.ID, "text": "hello", "mode": "chat", "seq": 0}
	request(false, "POST", send, 200)
	request(false, "POST", send, 409)
	poll := map[string]any{"action": "poll", "root": root, "key": s.key}
	origin = "chrome-extension://other"
	request(true, "POST", poll, 409)
	origin = "chrome-extension://fixture"
	if !strings.Contains(request(true, "POST", poll, 200), "hello") || strings.Contains(request(true, "POST", poll, 200), "hello") {
		t.Fatal("expected one delivery")
	}
	ack := map[string]any{"action": "update", "seq": 1, "state": "clicking", "root": root, "key": s.key}
	request(true, "POST", ack, 200)
	request(true, "POST", ack, 409)
	ack["state"] = "sent"
	request(true, "POST", ack, 200)
	ack["state"] = "done"
	ack["reply"] = "first answer"
	request(true, "POST", ack, 200)
	request(true, "POST", ack, 409)
	request(false, "POST", send, 409)
	send["seq"] = 1
	request(false, "POST", send, 200)
	s.deadline = time.Now().Add(-time.Second)
	if strings.Contains(request(true, "POST", poll, 200), "job") || s.Turns[1].State != "error" {
		t.Fatal("expired job")
	}
	root = "second"
	if strings.Contains(request(false, "GET", nil, 200), "first answer") || chat.session != nil {
		t.Fatal("stale project")
	}
	request(true, "POST", poll, 409)
}
