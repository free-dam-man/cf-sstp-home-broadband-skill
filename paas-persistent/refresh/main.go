package main

import (
	"bytes"
	"encoding/base64"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type cand struct {
	CC, Server string
	Port       int
	Proto      string
	Speed      int64
	Cfg        string
}

type state struct {
	Name, Server string
	Port         int
	Alive        bool
	Delay        int
}

var (
	src      = env("FEED_SOURCE", "https://www.vpngate.net/api/iphone/")
	dir      = env("LIST_DIR", "/tmp/lists")
	seedDir  = env("SEED_DIR", "/etc/app/seeds")
	ctl      = env("CORE_API", "http://127.0.0.1:19090")
	interval = envInt("REFRESH_SECONDS", 2700)
	maxN     = envInt("MAX_PER_COUNTRY", 4)
	country  []string
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}
func envInt(k string, d int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return d
}

func countries() []string {
	b, err := os.ReadFile(filepath.Join(seedDir, "countries.txt"))
	if err != nil {
		log.Println("countries list missing:", err)
		return nil
	}
	var out []string
	for _, l := range strings.Split(string(b), "\n") {
		l = strings.TrimSpace(l)
		if l != "" {
			out = append(out, strings.ToUpper(l))
		}
	}
	return out
}

func fetch() ([]cand, error) {
	cl := &http.Client{Timeout: 60 * time.Second}
	req, _ := http.NewRequest("GET", src, nil)
	req.Header.Set("User-Agent", "Mozilla/5.0")
	resp, err := cl.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 20<<20))
	if err != nil {
		return nil, err
	}
	s := string(body)
	if i := strings.Index(s, "\n"); i >= 0 && strings.HasPrefix(s, "*") {
		s = s[i+1:]
	}
	rd := csv.NewReader(strings.NewReader(s))
	rd.FieldsPerRecord = -1
	rd.LazyQuotes = true
	rows, err := rd.ReadAll()
	if err != nil {
		return nil, err
	}
	var out []cand
	for _, r := range rows {
		if len(r) < 15 || strings.HasPrefix(r[0], "#") || strings.HasPrefix(r[0], "*") {
			continue
		}
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(r[14]))
		if err != nil {
			continue
		}
		cfg := string(raw)
		c := cand{CC: strings.ToUpper(strings.TrimSpace(r[6])), Cfg: cfg}
		c.Speed, _ = strconv.ParseInt(strings.TrimSpace(r[4]), 10, 64)
		for _, l := range strings.Split(cfg, "\n") {
			f := strings.Fields(l)
			if len(f) >= 3 && f[0] == "remote" {
				c.Server = f[1]
				c.Port, _ = strconv.Atoi(f[2])
			}
			if len(f) >= 2 && f[0] == "proto" {
				c.Proto = strings.TrimSuffix(f[1], "4")
				c.Proto = strings.TrimSuffix(c.Proto, "6")
			}
		}
		if c.Server == "" || c.Port == 0 || net.ParseIP(c.Server) == nil {
			continue
		}
		if c.Proto == "" {
			c.Proto = "udp"
		}
		out = append(out, c)
	}
	return out, nil
}

func reachable(c cand) bool {
	if c.Proto != "tcp" {
		return true // UDP cannot be probed cheaply; health-check decides
	}
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(c.Server, strconv.Itoa(c.Port)), 5*time.Second)
	if err != nil {
		return false
	}
	conn.Close()
	return true
}

func block(cfg, tag string) string {
	a := strings.Index(cfg, "<"+tag+">")
	b := strings.Index(cfg, "</"+tag+">")
	if a < 0 || b < 0 || b < a {
		return ""
	}
	return strings.TrimSpace(cfg[a+len(tag)+2 : b])
}

func indent(s string) string {
	var sb strings.Builder
	for _, l := range strings.Split(s, "\n") {
		l = strings.TrimSpace(l)
		if l != "" {
			sb.WriteString("      " + l + "\n")
		}
	}
	return sb.String()
}

func render(c cand, name string) string {
	var b bytes.Buffer
	fmt.Fprintf(&b, "  - name: %s\n    type: openvpn\n    server: %s\n    port: %d\n    proto: %s\n    cipher: AES-128-CBC\n    auth: SHA1\n", name, c.Server, c.Port, c.Proto)
	for _, t := range []string{"ca", "cert", "key"} {
		fmt.Fprintf(&b, "    %s: |\n%s", t, indent(block(c.Cfg, t)))
	}
	return b.String()
}

// current provider state from core API
func providerState(cc string) []state {
	cl := &http.Client{Timeout: 10 * time.Second}
	resp, err := cl.Get(ctl + "/providers/proxies/" + strings.ToLower(cc))
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	var p struct {
		Proxies []struct {
			Name    string `json:"name"`
			Alive   bool   `json:"alive"`
			History []struct {
				Delay int `json:"delay"`
			} `json:"history"`
		} `json:"proxies"`
	}
	if json.NewDecoder(resp.Body).Decode(&p) != nil {
		return nil
	}
	var out []state
	for _, x := range p.Proxies {
		d := 0
		if n := len(x.History); n > 0 {
			d = x.History[n-1].Delay
		}
		out = append(out, state{Name: x.Name, Alive: x.Alive, Delay: d})
	}
	return out
}

// parse existing list file into entries keyed by name
func readList(path string) (map[string]string, []string) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, nil
	}
	m := map[string]string{}
	var order []string
	var cur string
	var buf strings.Builder
	flush := func() {
		if cur != "" {
			m[cur] = buf.String()
			order = append(order, cur)
		}
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "  - name: ") {
			flush()
			cur = strings.TrimSpace(strings.TrimPrefix(l, "  - name: "))
			buf.Reset()
		}
		if cur != "" {
			buf.WriteString(l + "\n")
		}
	}
	flush()
	return m, order
}

func serverOf(entry string) string {
	for _, l := range strings.Split(entry, "\n") {
		l = strings.TrimSpace(l)
		if strings.HasPrefix(l, "server: ") {
			return strings.TrimPrefix(l, "server: ")
		}
	}
	return ""
}

func writeAtomic(path, content string) error {
	tmp := path + ".new"
	if err := os.WriteFile(tmp, []byte(content), 0644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func reload(cc string) error {
	cl := &http.Client{Timeout: 15 * time.Second}
	req, _ := http.NewRequest("PUT", ctl+"/providers/proxies/"+strings.ToLower(cc), nil)
	resp, err := cl.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("status %d %s", resp.StatusCode, string(b))
	}
	return nil
}

func refreshOnce() {
	list, err := fetch()
	if err != nil || len(list) == 0 {
		log.Printf("refresh skipped: source fetch failed or empty: %v", err)
		return
	}
	byCC := map[string][]cand{}
	for _, c := range list {
		byCC[c.CC] = append(byCC[c.CC], c)
	}
	for _, cc := range country {
		path := filepath.Join(dir, strings.ToLower(cc)+".yaml")
		old, order := readList(path)
		st := providerState(cc)
		alive := map[string]bool{}
		for _, s := range st {
			if s.Alive {
				alive[s.Name] = true
			}
		}
		// candidates: TCP reachable only (UDP unprobed)
		var cs []cand
		var mu sync.Mutex
		var wg sync.WaitGroup
		sem := make(chan struct{}, 16)
		for _, c := range byCC[cc] {
			wg.Add(1)
			sem <- struct{}{}
			go func(c cand) {
				defer wg.Done()
				ok := reachable(c)
				<-sem
				if ok {
					mu.Lock()
					cs = append(cs, c)
					mu.Unlock()
				}
			}(c)
		}
		wg.Wait()
		var tcpOnly []cand
		for _, c := range cs {
			if c.Proto == "tcp" {
				tcpOnly = append(tcpOnly, c)
			}
		}
		// Only add TCP candidates. Adding unprobed UDP candidates was observed to
		// break an otherwise healthy UDP exit after provider reload.
		cs = tcpOnly
		sort.Slice(cs, func(i, j int) bool { return cs[i].Speed > cs[j].Speed })
		var entries []string
		used := map[string]bool{}
		// 1. keep currently healthy entries first
		for _, n := range order {
			if alive[n] && len(entries) < maxN {
				entries = append(entries, old[n])
				used[serverOf(old[n])] = true
			}
		}
		kept := len(entries)
		// 2. add fresh reachable candidates
		added := 0
		for _, c := range cs {
			if len(entries) >= maxN {
				break
			}
			if used[c.Server] {
				continue
			}
			entries = append(entries, render(c, fmt.Sprintf("%s-N%d-%s", cc, added+1, c.Server)))
			used[c.Server] = true
			added++
		}
		// 3. if still nothing new and nothing healthy, keep old entries (never wipe)
		if len(entries) == 0 {
			log.Printf("%s: no healthy or reachable entries; keeping existing list (%d)", cc, len(order))
			continue
		}
		if kept == len(order) && added == 0 {
			continue // unchanged
		}
		for i := range entries {
			if !strings.HasSuffix(entries[i], "\n") {
				entries[i] += "\n"
			}
		}
		content := "proxies:\n" + strings.Join(entries, "")
		prev, prevErr := os.ReadFile(path)
		if err := writeAtomic(path, content); err != nil {
			log.Printf("%s: write failed: %v", cc, err)
			continue
		}
		if err := reload(cc); err != nil {
			log.Printf("%s: reload failed, restoring previous list: %v", cc, err)
			if prevErr == nil {
				_ = writeAtomic(path, string(prev))
				_ = reload(cc)
			}
			continue
		}
		log.Printf("%s: kept_healthy=%d added=%d total=%d", cc, kept, added, len(entries))
	}
}

func main() {
	log.SetFlags(log.Ltime)
	country = countries()
	os.MkdirAll(dir, 0755)
	for _, cc := range country {
		p := filepath.Join(dir, strings.ToLower(cc)+".yaml")
		if _, err := os.Stat(p); err != nil {
			if b, err := os.ReadFile(filepath.Join(seedDir, strings.ToLower(cc)+".yaml")); err == nil {
				os.WriteFile(p, b, 0644)
			}
		}
	}
	if len(os.Args) > 1 && os.Args[1] == "--once" {
		refreshOnce()
		return
	}
	// wait for core API
	for i := 0; i < 60; i++ {
		if resp, err := http.Get(ctl + "/version"); err == nil {
			resp.Body.Close()
			break
		}
		time.Sleep(time.Second)
	}
	time.Sleep(time.Duration(envInt("FIRST_REFRESH_DELAY", 300)) * time.Second)
	for {
		refreshOnce()
		time.Sleep(time.Duration(interval) * time.Second)
	}
}
