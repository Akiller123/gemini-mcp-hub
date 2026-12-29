package tools

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gemini-mcp-hub/internal/config"
	"gemini-mcp-hub/internal/logger"
	"gemini-mcp-hub/internal/security"
)

func TestBytesContainsASCIIFold(t *testing.T) {
	cases := []struct {
		hay    string
		needle string
		want   bool
	}{
		{"Hello World GeminiMCP", "geminimcp", true},
		{"Hello World GeminiMCP", "world", true},
		{"Hello World GeminiMCP", "missing", false},
		{"abc", "abcd", false},
		{"ABC", "abc", true},
		{"", "", true},
	}
	for _, tc := range cases {
		got := bytesContainsASCIIFold([]byte(tc.hay), []byte(tc.needle))
		if got != tc.want {
			t.Fatalf("bytesContainsASCIIFold(%q, %q) = %v, want %v", tc.hay, tc.needle, got, tc.want)
		}
	}
}

func TestGrepSearchCancelNoDeadlock(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 400; i++ {
		_ = os.WriteFile(filepath.Join(dir, fmt.Sprintf("f%03d.txt", i)), []byte("alpha beta\nTargetToken line\n"), 0o644)
	}
	cfgMgr, err := config.Load(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	_ = cfgMgr.Update(func(c *config.Config) {
		c.AllowedRoots = []string{dir}
		c.DefaultWorkspaceDir = dir
	})
	log, err := logger.New(filepath.Join(dir, "logs"), "error", 5, 1, false)
	if err != nil {
		t.Fatal(err)
	}
	defer log.Close()

	b := NewBundle(cfgMgr, log, security.NewGuard(cfgMgr))
	defer b.Shutdown()

	ctx, cancel := context.WithCancel(context.Background())
	cancel() // pre-canceled context must return immediately without deadlocking on channel send
	_, err = b.handleGrepSearch(ctx, map[string]any{"query": "TargetToken", "path": dir})
	if err != nil {
		t.Fatalf("unexpected error on canceled grep: %v", err)
	}
}

func BenchmarkASCIIFoldLineMatch(b *testing.B) {
	line := []byte("func (b *Bundle) handleGrepSearch(ctx context.Context, args map[string]any) (*mcp.ToolResult, error) { // TargetMarker")
	needle := []byte("targetmarker")
	b.Run("ZeroAllocBytesFold", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if !bytesContainsASCIIFold(line, needle) {
				b.Fatal("expected match")
			}
		}
	})
	b.Run("LegacyToLowerString", func(b *testing.B) {
		b.ReportAllocs()
		sNeedle := "targetmarker"
		for i := 0; i < b.N; i++ {
			if !strings.Contains(strings.ToLower(string(line)), sNeedle) {
				b.Fatal("expected match")
			}
		}
	})
}
