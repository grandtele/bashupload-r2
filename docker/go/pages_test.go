package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBrowserPages(t *testing.T) {
	oldPassword := password
	password = "private-password"
	t.Cleanup(func() { password = oldPassword })

	for _, path := range []string{"/", "/help", "/help/", "/disclaimer", "/privacy"} {
		res := httptest.NewRecorder()
		handleRequest(res, httptest.NewRequest(http.MethodGet, path, nil))
		if res.Code != http.StatusOK || !strings.Contains(res.Body.String(), "<h1>") {
			t.Errorf("%s did not serve a public page: %d", path, res.Code)
		}
	}
	files, err := embeddedStaticFiles.ReadDir("public")
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		res := httptest.NewRecorder()
		handleRequest(res, httptest.NewRequest(http.MethodGet, "/"+file.Name(), nil))
		if res.Code != http.StatusOK || res.Body.Len() == 0 {
			t.Errorf("missing browser asset %s", file.Name())
		}
	}
	res := httptest.NewRecorder()
	handleRequest(res, httptest.NewRequest(http.MethodGet, "/abc123.html", nil))
	if res.Code != http.StatusUnauthorized {
		t.Errorf("expected protected download, got %d", res.Code)
	}
}

func TestHelpAndPolicyAliases(t *testing.T) {
	for path, target := range map[string]string{
		"/terms": "/disclaimer", "/tos": "/disclaimer",
		"/abuse": "/disclaimer#contact", "/contact": "/disclaimer#contact",
	} {
		res := httptest.NewRecorder()
		handleRequest(res, httptest.NewRequest(http.MethodGet, path, nil))
		if res.Code != http.StatusFound || res.Header().Get("Location") != target {
			t.Errorf("%s did not redirect to %s", path, target)
		}
	}
	req := httptest.NewRequest(http.MethodGet, "http://upload.test/help", nil)
	req.Header.Set("User-Agent", "curl/8")
	res := httptest.NewRecorder()
	handleRequest(res, req)
	if !strings.Contains(res.Body.String(), "curl http://upload.test -T file.txt") {
		t.Error("expected command-line help")
	}
}
