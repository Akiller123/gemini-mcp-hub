package main

import (
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"gemini-mcp-hub/internal/admin"
)

func launchExistingWorkbench(port int, dir string) bool {
	client := http.Client{Timeout: time.Second}
	r, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/workbench", port))
	if err != nil {
		return false
	}
	defer r.Body.Close()
	if r.StatusCode != 200 || r.Header.Get("X-Hub-Workbench") != "1" {
		return false
	}
	launchWorkbench(port, dir)
	return true
}
func launchWorkbench(port int, dir string) {
	addr := fmt.Sprintf("http://127.0.0.1:%d/workbench", port)
	for _, root := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles"), os.Getenv("LOCALAPPDATA")} {
		if !filepath.IsAbs(root) {
			continue
		}
		path := filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe")
		if _, err := os.Stat(path); err != nil {
			continue
		}
		cmd := exec.Command(path, "--profile-directory=Default", "--app="+addr, "--window-size=1450,930")
		if cmd.Start() == nil {
			_ = cmd.Process.Release()
			return
		}
	}
	for _, root := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")} {
		if !filepath.IsAbs(root) {
			continue
		}
		path := filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe")
		if _, err := os.Stat(path); err != nil {
			continue
		}
		cmd := exec.Command(path, "--app="+addr, "--user-data-dir="+filepath.Join(dir, "workbench-profile"), "--no-first-run", "--disable-background-networking", "--no-default-browser-check", "--window-size=1450,930")
		if cmd.Start() == nil {
			_ = cmd.Process.Release()
			return
		}
	}
	admin.OpenBrowser(addr)
}
