package tools

import "testing"

func TestBrowserGuardAllowsLocalhostBlocksSSRFAndSchemes(t *testing.T) {
	b := &Bundle{}
	allowed := []string{
		"about:blank",
		"http://127.0.0.1:8080/index.html",
		"http://localhost:3000/app",
		"http://[::1]:5173/",
		"https://example.com",
	}
	for _, u := range allowed {
		if err := b.validateBrowserURL(u); err != nil {
			t.Fatalf("expected %q to be allowed, got: %v", u, err)
		}
	}

	blocked := []string{
		"file:///C:/Windows/win.ini",
		"javascript:alert(1)",
		"chrome://settings",
		"http://169.254.169.254/latest/meta-data/",
		"http://192.168.1.1/",
		"http://10.0.0.1/",
		"http://100.64.0.1/",
		"http://0.0.0.0:8080/",
	}
	for _, u := range blocked {
		if err := b.validateBrowserURL(u); err == nil {
			t.Fatalf("expected %q to be blocked, but it was allowed", u)
		}
	}
}
