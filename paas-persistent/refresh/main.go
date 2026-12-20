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

type mirrorItem struct {
	CC         string
	Server     string
	Port       int
	Speed      int64
	LastSeen   string
	ConfigPath string
	Verified   bool
}

type state struct {
	Name, Server string
	Port         int
	Alive        bool
	Delay        int
}

var (
	src         = env("FEED_SOURCE", "https://www.vpngate.net/api/iphone/")
	mirrorIndex = env("MIRROR_INDEX", "https://raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror/main/pool/servers.json")
	mirrorBase  = env("MIRROR_BASE", "https://raw.githubusercontent.com/GeorgeXie2333/vpngate-list-mirror/main/")
	dir         = env("LIST_DIR", "/tmp/lists")
	seedDir     = env("SEED_DIR", "/etc/app/seeds")
	ctl         = env("CORE_API", "http://127.0.0.1:19090")
	interval    = envInt("REFRESH_SECONDS", 2700)
	maxN        = envInt("MAX_PER_COUNTRY", 3)
	country     []string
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

func parseOvpnMeta(cfg string) (server string, port int, proto string) {
	for _, l := range strings.Split(cfg, "\n") {
		f := strings.Fields(l)
		if len(f) >= 3 && f[0] == "remote" {
			server = f[1]
			port, _ = strconv.Atoi(f[2])
		}
		if len(f) >= 2 && f[0] == "proto" {
			proto = strings.TrimSuffix(strings.TrimSuffix(strings.ToLower(f[1]), "4"), "6")
		}
	}
	if proto == "" {
		proto = "udp"
	}
	return
}

func fetchAPI(want map[string]bool) (map[string][]cand, error) {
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
	out := map[string][]cand{}
	for _, r := range rows {
		if len(r) < 15 || strings.HasPrefix(r[0], "#") || strings.HasPrefix(r[0], "*") {
			continue
		}
		cc := strings.ToUpper(strings.TrimSpace(r[6]))
		if !want[cc] {
			continue
		}
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(r[14]))
		if err != nil {
			continue
		}
		cfg := string(raw)
		srv, port, proto := parseOvpnMeta(cfg)
		if srv == "" || port == 0 || net.ParseIP(srv) == nil || proto != "tcp" {
			continue
		}
		if block(cfg, "ca") == "" || block(cfg, "cert") == "" || block(cfg, "key") == "" {
			continue
		}
		spd, _ := strconv.ParseInt(strings.TrimSpace(r[4]), 10, 64)
		out[cc] = append(out[cc], cand{CC: cc, Server: srv, Port: port, Proto: proto, Speed: spd, Cfg: cfg})
	}
	return out, nil
}

// Stream-decode pool/servers.json so only target countries' TCP metadata stays in RAM.
func fetchMirrorIndex(want map[string]bool) (map[string][]mirrorItem, error) {
	if mirrorIndex == "" {
		return nil, nil
	}
	cl := &http.Client{Timeout: 60 * time.Second}
	req, _ := http.NewRequest("GET", mirrorIndex, nil)
	req.Header.Set("User-Agent", "Mozilla/5.0")
	resp, err := cl.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("mirror status %d", resp.StatusCode)
	}
	dec := json.NewDecoder(io.LimitReader(resp.Body, 32<<20))
	tok, err := dec.Token()
	if err != nil || tok != json.Delim('{') {
		return nil, fmt.Errorf("mirror bad root")
	}
	out := map[string][]mirrorItem{}
	for dec.More() {
		k, err := dec.Token()
		if err != nil {
			return nil, err
		}
		key, _ := k.(string)
		if key != "servers" {
			var skip json.RawMessage
			if err := dec.Decode(&skip); err != nil {
				return nil, err
			}
			continue
		}
		tok, err := dec.Token()
		if err != nil || tok != json.Delim('[') {
			return nil, fmt.Errorf("mirror bad servers array")
		}
		for dec.More() {
			var s struct {
				CC           string `json:"country_code"`
				IP           string `json:"ip"`
				ProbeReason  string `json:"probe_reason"`
				Speed        int64  `json:"speed_bps"`
				LastSeen     string `json:"last_seen_at"`
				ProbeTargets []struct {
					IP   string `json:"ip"`
					Port int    `json:"port"`
				} `json:"probe_targets"`
				Config struct {
					Path string `json:"path"`
				} `json:"config"`
				VPNProbe struct {
					Status string `json:"status"`
				} `json:"vpn_probe"`
			}
			if err := dec.Decode(&s); err != nil {
				return nil, err
			}
			cc := strings.ToUpper(strings.TrimSpace(s.CC))
			if !want[cc] || strings.ToLower(s.ProbeReason) != "tcp" || s.Config.Path == "" || len(s.ProbeTargets) == 0 {
				continue
			}
			srv := s.ProbeTargets[0].IP
			port := s.ProbeTargets[0].Port
			if srv == "" || port == 0 || net.ParseIP(srv) == nil {
				continue
			}
			out[cc] = append(out[cc], mirrorItem{
				CC:         cc,
				Server:     srv,
				Port:       port,
				Speed:      s.Speed,
				LastSeen:   s.LastSeen,
				ConfigPath: strings.TrimPrefix(s.Config.Path, "/"),
				Verified:   s.VPNProbe.Status == "verified",
			})
		}
		_, _ = dec.Token() // ']'
	}
	for cc := range out {
		sort.Slice(out[cc], func(i, j int) bool {
			if out[cc][i].Verified != out[cc][j].Verified {
				return out[cc][i].Verified
			}
			if out[cc][i].LastSeen != out[cc][j].LastSeen {
				return out[cc][i].LastSeen > out[cc][j].LastSeen
			}
			return out[cc][i].Speed > out[cc][j].Speed
		})
	}
	return out, nil
}

func fetchMirrorConfig(m mirrorItem) (cand, bool) {
	cl := &http.Client{Timeout: 20 * time.Second}
	url := strings.TrimRight(mirrorBase, "/") + "/" + m.ConfigPath
	req, _ := http.NewRequest("GET", url, nil)
	req.Header.Set("User-Agent", "Mozilla/5.0")
	resp, err := cl.Do(req)
	if err != nil {
		return cand{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return cand{}, false
	}
	var doc struct {
		B64 string `json:"openvpn_config_base64"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&doc); err != nil {
		return cand{}, false
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(doc.B64))
	if err != nil {
		return cand{}, false
	}
	cfg := string(raw)
	srv, port, proto := parseOvpnMeta(cfg)
	if srv == "" || port == 0 || net.ParseIP(srv) == nil || proto != "tcp" {
		return cand{}, false
	}
	if block(cfg, "ca") == "" || block(cfg, "cert") == "" || block(cfg, "key") == "" {
		return cand{}, false
	}
	return cand{CC: m.CC, Server: srv, Port: port, Proto: "tcp", Speed: m.Speed, Cfg: cfg}, true
}

func tcpReachable(server string, port int) bool {
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(server, strconv.Itoa(port)), 4*time.Second)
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
	want := map[string]bool{}
	for _, cc := range country {
		want[cc] = true
	}
	apiByCC, err1 := fetchAPI(want)
	if err1 != nil {
		log.Printf("primary source warn: %v", err1)
	}
	mirrorByCC, err2 := fetchMirrorIndex(want)
	if err2 != nil {
		log.Printf("mirror source warn: %v", err2)
	}
	if len(apiByCC) == 0 && len(mirrorByCC) == 0 {
		log.Printf("refresh skipped: all sources failed or empty")
		return
	}
	log.Printf("sources ready: api_countries=%d mirror_countries=%d", len(apiByCC), len(mirrorByCC))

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
		var entries []string
		used := map[string]bool{}
		for _, n := range order {
			if alive[n] && len(entries) < maxN {
				entries = append(entries, old[n])
				used[serverOf(old[n])] = true
			}
		}
		kept := len(entries)
		if kept >= maxN {
			continue
		}

		added := 0
		if apiList := apiByCC[cc]; len(apiList) > 0 {
			var okList []cand
			var mu sync.Mutex
			var wg sync.WaitGroup
			sem := make(chan struct{}, 12)
			for _, c := range apiList {
				if used[c.Server] {
					continue
				}
				wg.Add(1)
				sem <- struct{}{}
				go func(c cand) {
					defer wg.Done()
					ok := tcpReachable(c.Server, c.Port)
					<-sem
					if ok {
						mu.Lock()
						okList = append(okList, c)
						mu.Unlock()
					}
				}(c)
			}
			wg.Wait()
			sort.Slice(okList, func(i, j int) bool { return okList[i].Speed > okList[j].Speed })
			for _, c := range okList {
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
		}

		if len(entries) < maxN {
			mList := mirrorByCC[cc]
			if len(mList) > 24 {
				mList = mList[:24]
			}
			var mReach []mirrorItem
			var mu sync.Mutex
			var wg sync.WaitGroup
			sem := make(chan struct{}, 12)
			for _, m := range mList {
				if used[m.Server] {
					continue
				}
				wg.Add(1)
				sem <- struct{}{}
				go func(m mirrorItem) {
					defer wg.Done()
					ok := tcpReachable(m.Server, m.Port)
					<-sem
					if ok {
						mu.Lock()
						mReach = append(mReach, m)
						mu.Unlock()
					}
				}(m)
			}
			wg.Wait()
			sort.Slice(mReach, func(i, j int) bool {
				if mReach[i].Verified != mReach[j].Verified {
					return mReach[i].Verified
				}
				return mReach[i].LastSeen > mReach[j].LastSeen
			})
			for _, m := range mReach {
				if len(entries) >= maxN {
					break
				}
				if used[m.Server] {
					continue
				}
				c, ok := fetchMirrorConfig(m)
				if !ok {
					continue
				}
				entries = append(entries, render(c, fmt.Sprintf("%s-M%d-%s", cc, added+1, c.Server)))
				used[c.Server] = true
				added++
			}
		}

		if len(entries) == 0 {
			log.Printf("%s: no healthy or reachable entries; keeping existing list (%d)", cc, len(order))
			continue
		}
		if kept == len(order) && added == 0 {
			continue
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
