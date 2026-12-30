package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go/aws"
	"github.com/aws/aws-sdk-go/aws/credentials"
	"github.com/aws/aws-sdk-go/aws/session"
	"github.com/aws/aws-sdk-go/service/s3"
)

func TestMultipart(t *testing.T) {
	// Exercise the SDK's actual HTTP requests without external storage credentials.
	var manifest []byte
	storage := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		switch {
		case strings.HasPrefix(r.URL.Path, "/bucket/"+sessionPrefix):
			switch r.Method {
			case "PUT":
				manifest, _ = io.ReadAll(r.Body)
			case "GET":
				if manifest == nil {
					http.NotFound(w, r)
					return
				}
				w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
				w.Write(manifest)
			case "DELETE":
				manifest = nil
				w.WriteHeader(http.StatusNoContent)
			}
		case r.Method == "POST" && query.Has("uploads"):
			if r.Header.Get("X-Amz-Meta-Expirationseconds") != "61" || r.Header.Get("X-Amz-Meta-Onetime") != "false" {
				t.Error("missing expiration metadata")
			}
			fmt.Fprint(w, `<InitiateMultipartUploadResult><UploadId>test-id</UploadId></InitiateMultipartUploadResult>`)
		case query.Get("uploadId") != "test-id":
			t.Error("invalid upload ID")
			http.Error(w, "invalid ID", 400)
		case r.Method == "PUT":
			body, _ := io.ReadAll(r.Body)
			if string(body) != "data" || query.Get("partNumber") != "1" {
				t.Error("incorrect part")
			}
			w.Header().Set("ETag", `"etag-1"`)
		case r.Method == "POST":
			body, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(body), "etag-1") {
				t.Error("missing ETag")
			}
			fmt.Fprint(w, `<CompleteMultipartUploadResult><ETag>complete</ETag></CompleteMultipartUploadResult>`)
		case r.Method == "DELETE":
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request %s", r.URL)
			http.NotFound(w, r)
		}
	}))
	defer storage.Close()
	client, bucket, pass, limiter := s3Client, bucketName, password, uploadLimiter
	maximum, multiLimit, allowLong := maxUploadSize, maxAgeForMultiDownload, allowLifetimeOverMaxAge
	defer func() {
		s3Client, bucketName, password, uploadLimiter = client, bucket, pass, limiter
		maxUploadSize, maxAgeForMultiDownload, allowLifetimeOverMaxAge = maximum, multiLimit, allowLong
	}()
	maxUploadSize, maxAgeForMultiDownload, allowLifetimeOverMaxAge = 5, 61, false
	bucketName, password, uploadLimiter = "bucket", "secret", nil
	s3Client = s3.New(session.Must(session.NewSession(&aws.Config{
		Endpoint: aws.String(storage.URL), Region: aws.String("auto"), S3ForcePathStyle: aws.Bool(true),
		Credentials: credentials.NewStaticCredentials("local", "local", ""), MaxRetries: aws.Int(0),
	})))
	send := func(method, path, body, token, pass, size string, want int) string {
		t.Helper()
		req := httptest.NewRequest(method, "https://test.local"+path, strings.NewReader(body))
		req.Header.Set("Authorization", pass)
		req.Header.Set("X-Upload-Size", size)
		req.Header.Set("X-Upload-Token", token)
		req.Header.Set("X-Expiration-Seconds", "3600")
		res := httptest.NewRecorder()
		handleRequest(res, req)
		if res.Code != want {
			t.Fatalf("%s %s got %d %s, want %d", method, path, res.Code, res.Body.String(), want)
		}
		return res.Body.String()
	}
	send("POST", multipartPath, "", "", password, "6", 413)
	start := func() string {
		reply := send("POST", multipartPath, "", "", password, "4", 201)
		return strings.Fields(reply)[0]
	}
	token := start()
	send("GET", "/"+sessionPrefix+token, "", "", password, "", 404)
	send("PUT", multipartPath+"/1", "data", token, "wrong", "", 401)
	send("PUT", multipartPath+"/1", "bad", token, password, "", 400)
	tag := send("PUT", multipartPath+"/1", "data", token, password, "", 200)
	send("POST", multipartPath+"/complete", tag+tag, token, password, "", 400)
	result := send("POST", multipartPath+"/complete", tag, token, password, "", 200)
	if !strings.Contains(result, "https://test.local/") || !strings.Contains(result, "reduced to 1 minute 1 second") {
		t.Fatal(result)
	}
	send("PUT", multipartPath+"/1", "data", token, password, "", 404)
	token = start()
	send("DELETE", multipartPath, "", token, password, "", 204)
	send("PUT", multipartPath+"/1", "data", token, password, "", 404)
}

func TestOneTimeResponse(t *testing.T) {
	res := httptest.NewRecorder()
	uploadResponse(res, httptest.NewRequest("PUT", "https://test.local/", nil), "test.bin", 0, false)
	if res.Header().Get("X-One-Time-Upload") != "true" || !strings.Contains(res.Body.String(), "only be downloaded once") {
		t.Fatal(res.Body.String())
	}
}
