package tools

import (
	"fmt"
	"net"
	"net/url"
	"strings"
)

// isBlockedBrowserIP reports whether ip is a private LAN, cloud metadata
// (link-local 169.254.x.x), CGNAT, unspecified, multicast, or broadcast address.
// Loopback (127.0.0.1 / ::1) is intentionally ALLOWED so Gemini can preview and
// test local dev servers started on the user's PC (e.g. http://127.0.0.1:8080).
func isBlockedBrowserIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip.IsLoopback() {
		return false
	}
	if ip.IsPrivate() || ip.IsUnspecified() ||
		ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() || ip.IsMulticast() {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		switch {
		case v4[0] == 0:
			return true
		case v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127: // 100.64.0.0/10 CGNAT
			return true
		case v4[0] == 192 && v4[1] == 0 && v4[2] == 0: // 192.0.0.0/24
			return true
		// NOTE: Do NOT block 198.18.0.0/15 — Clash/Mihomo/Sing-Box TUN Fake-IP proxies map public domains into 198.18.x.x!
		case v4[0] >= 240: // 240.0.0.0/4 reserved/broadcast
			return true
		}
	}
	return false
}

// validateBrowserURL blocks non-http(s) schemes (such as file://, javascript:,
// chrome://) and private LAN / cloud-metadata SSRF targets while allowing
// localhost / 127.0.0.1 / ::1 for local web development and visual testing.
func (b *Bundle) validateBrowserURL(raw string) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return fmt.Errorf("url is required")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid url %q: %w", raw, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "about" {
		if strings.EqualFold(u.String(), "about:blank") {
			return nil
		}
		return fmt.Errorf("blocked url scheme %q (only http/https/about:blank allowed)", scheme)
	}
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("blocked url scheme %q (only http/https/about:blank allowed)", scheme)
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return fmt.Errorf("url %q has no host", raw)
	}
	if host == "localhost" {
		return nil
	}
	if ip := net.ParseIP(host); ip != nil {
		if isBlockedBrowserIP(ip) {
			return fmt.Errorf("blocked private/LAN/metadata address %q (loopback 127.0.0.1/localhost and public URLs are allowed)", host)
		}
		return nil
	}
	ips, err := net.LookupIP(host)
	if err != nil {
		// Let browser handle offline/DNS errors if lookup fails on an external domain
		return nil
	}
	for _, ip := range ips {
		if isBlockedBrowserIP(ip) {
			return fmt.Errorf("blocked host %q: resolves to private/LAN/metadata address %s", host, ip.String())
		}
	}
	return nil
}
