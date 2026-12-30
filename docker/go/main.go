package main

import (
	"bytes"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go/aws"
	"github.com/aws/aws-sdk-go/aws/awserr"
	"github.com/aws/aws-sdk-go/aws/credentials"
	"github.com/aws/aws-sdk-go/aws/session"
	"github.com/aws/aws-sdk-go/service/s3"
	"github.com/aws/aws-sdk-go/service/s3/s3manager"
	"github.com/gabriel-vasile/mimetype"
)

type configResponse struct {
	ContactEmail            string `json:"contactEmail"`
	AllowLifetimeOverMaxAge bool   `json:"allowLifetimeOverMaxAge"`
	NoCleanup               bool   `json:"noCleanup"`
	PartSize                int64  `json:"partSize"`
	MaxAgeForMultiDownload  int64  `json:"maxAgeForMultiDownload"`
	MaxUploadSize           int64  `json:"maxUploadSize"`
	MaxAge                  int64  `json:"maxAge"`
	NeedPassword            bool   `json:"needPassword"`
}

var (
	s3Client                *s3.S3
	uploader                *s3manager.Uploader
	bucketName              string
	maxUploadSize           int64
	maxAge                  int64
	maxAgeForMultiDownload  int64
	allowLifetimeOverMaxAge bool
	password                string
	port                    string
	disableCleanup          bool
	uploadRateLimit         int64
	uploadRateLimitWindow   int64
	trustProxyHeaders       bool
	uploadLimiter           *rateLimiter
)

//go:embed public/*
var embeddedStaticFiles embed.FS

func init() {
	rand.Seed(time.Now().UnixNano())

	accountID := os.Getenv("R2_ACCOUNT_ID")
	accessKeyID := os.Getenv("R2_ACCESS_KEY_ID")
	secretAccessKey := os.Getenv("R2_SECRET_ACCESS_KEY")
	bucketName = os.Getenv("R2_BUCKET_NAME")

	maxUploadSize = parseInt64(os.Getenv("MAX_UPLOAD_SIZE"), 5368709120)
	maxAge = parseInt64(os.Getenv("MAX_AGE"), 3600)
	maxAgeForMultiDownload = parseInt64(os.Getenv("MAX_AGE_FOR_MULTIDOWNLOAD"), 86400)
	allowLifetimeOverMaxAge = os.Getenv("ALLOW_LIFETIME_OVER_MAX_AGE") == "true"
	password = os.Getenv("PASSWORD")
	port = os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}

	if envNoCleanup := os.Getenv("NO_CLEANUP"); envNoCleanup != "" {
		disableCleanup = envNoCleanup == "1" || strings.EqualFold(envNoCleanup, "true")
	}

	uploadRateLimit = parseInt64(os.Getenv("UPLOAD_RATE_LIMIT"), 10)
	uploadRateLimitWindow = parseInt64(os.Getenv("UPLOAD_RATE_LIMIT_WINDOW"), 60)
	// Only accept forwarded addresses from a trusted reverse proxy.
	trustProxyHeaders = !strings.EqualFold(os.Getenv("TRUST_PROXY_HEADERS"), "false")
	if uploadRateLimit > 0 && uploadRateLimitWindow > 0 {
		uploadLimiter = newRateLimiter(int(uploadRateLimit), time.Duration(uploadRateLimitWindow)*time.Second)
	}

	endpoint := fmt.Sprintf("https://%s.r2.cloudflarestorage.com", accountID)
	sess := session.Must(session.NewSession(&aws.Config{
		Region:      aws.String("auto"),
		Endpoint:    aws.String(endpoint),
		Credentials: credentials.NewStaticCredentials(accessKeyID, secretAccessKey, ""),
	}))

	s3Client = s3.New(sess)
	uploader = s3manager.NewUploaderWithClient(s3Client)

	log.Printf("BashUpload Go server initialized")
	log.Printf("R2 Bucket: %s", bucketName)
	log.Printf("Max upload size: %s", formatBytes(maxUploadSize))
	log.Printf("Max age: %ds", maxAge)
	if uploadLimiter != nil {
		log.Printf("Upload rate limit: %d requests per %ds per IP", uploadRateLimit, uploadRateLimitWindow)
	} else {
		log.Printf("Upload rate limit: disabled")
	}
}

func main() {
	if disableCleanup {
		log.Printf("Scheduled cleanup disabled via NO_CLEANUP")
	} else {
		go func() {
			time.Sleep(10 * time.Second)
			cleanupExpiredFiles()

			ticker := time.NewTicker(5 * time.Minute)
			defer ticker.Stop()

			for range ticker.C {
				cleanupExpiredFiles()
			}
		}()
	}

	http.HandleFunc("/", handleRequest)
	http.HandleFunc("/api/config", handleConfig)

	log.Printf("Server starting on port %s", port)
	if err := http.ListenAndServe(":"+port, nil); err != nil {
		log.Fatal(err)
	}
}

func handleConfig(w http.ResponseWriter, r *http.Request) {
	config := configResponse{
		ContactEmail:            os.Getenv("CONTACT_EMAIL"),
		AllowLifetimeOverMaxAge: allowLifetimeOverMaxAge,
		NoCleanup:               disableCleanup,
		PartSize:                partSize,
		MaxAgeForMultiDownload:  maxAgeForMultiDownload,
		MaxUploadSize:           maxUploadSize,
		MaxAge:                  maxAge,
		NeedPassword:            password != "",
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")

	json.NewEncoder(w).Encode(config)
}

func handleRequest(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path

	switch r.Method {
	case "GET":
		if path == "/" || path == "/help" || path == "/help/" {
			handleRoot(w, r)
		} else {
			handleGetFile(w, r)
		}
	case "DELETE":
		if path != multipartPath {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		fallthrough
	case "PUT", "POST":
		handleUpload(w, r)
	default:
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
	}
}

func serverOrigin(r *http.Request) string {
	origin := url.URL{Scheme: "http", Host: r.Host}
	if r.TLS != nil || (trustProxyHeaders && strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")) {
		origin.Scheme = "https"
	}
	return origin.String()
}

func handleRoot(w http.ResponseWriter, r *http.Request) {
	userAgent := r.Header.Get("User-Agent")
	if strings.Contains(strings.ToLower(userAgent), "curl") && !strings.Contains(r.Header.Get("Accept"), "text/html") {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		fmt.Fprintf(w, `BashUpload - One-time File Sharing Service

Usage
  curl %[1]s -T file.txt
  curl %[1]s -d "text content"
  curl -H "X-Expiration-Seconds: 3600" %[1]s -T file.txt

Large files or HTTP 413
  curl -fsS %[1]s/upload.sh -o upload.sh
  bash upload.sh %[1]s large-file.tar.gz

Files are deleted after the first download by default.
Set X-Expiration-Seconds to allow multiple downloads until expiration.
Use 3600 for one hour, 7200 for two hours or 86400 for one day.
`, serverOrigin(r))
	} else if r.URL.Path == "/" {
		serveStaticFile(w, r, "index.html")
	} else {
		serveStaticFile(w, r, "help.html")
	}
}

func handleGetFile(w http.ResponseWriter, r *http.Request) {
	fileName := strings.TrimPrefix(r.URL.Path, "/")

	if strings.HasPrefix(fileName, sessionPrefix) {
		http.NotFound(w, r)
		return
	}
	switch strings.TrimSuffix(fileName, "/") {
	case "terms", "tos":
		http.Redirect(w, r, "/disclaimer", http.StatusFound)
		return
	case "abuse", "contact":
		http.Redirect(w, r, "/disclaimer#contact", http.StatusFound)
		return
	case "disclaimer", "privacy":
		serveStaticFile(w, r, strings.TrimSuffix(fileName, "/")+".html")
		return
	case "index.html", "help.html", "disclaimer.html", "privacy.html", "style.css", "upload.css",
		"mark.svg", "computer.svg", "site.js", "upload.js", "transfer.js", "upload.sh":
		serveStaticFile(w, r, fileName)
		return
	}

	if password != "" && !checkPassword(r) {
		w.Header().Set("WWW-Authenticate", `Basic realm="Password Required"`)
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}

	downloadFile(w, r, fileName)
}

func serveStaticFile(w http.ResponseWriter, r *http.Request, fileName string) {
	filePath := "public/" + fileName
	data, err := embeddedStaticFiles.ReadFile(filePath)
	if err != nil {
		http.NotFound(w, r)
		return
	}

	mtype := mimetype.Lookup(fileName)
	if mtype != nil {
		w.Header().Set("Content-Type", mtype.String())
	}

	reader := bytes.NewReader(data)
	http.ServeContent(w, r, fileName, time.Now(), reader)
}

func downloadFile(w http.ResponseWriter, r *http.Request, fileName string) {
	headInput := &s3.HeadObjectInput{
		Bucket: aws.String(bucketName),
		Key:    aws.String(fileName),
	}

	headOutput, err := s3Client.HeadObject(headInput)
	if err != nil {
		http.Error(w, "File not found", http.StatusNotFound)
		return
	}

	isOneTime := true
	if headOutput.Metadata["Onetime"] != nil {
		isOneTime = *headOutput.Metadata["Onetime"] == "true"
	}

	expires := fileExpiration(headOutput.Metadata, aws.TimeValue(headOutput.LastModified))
	if !expires.IsZero() && time.Now().After(expires) {
		s3Client.DeleteObject(&s3.DeleteObjectInput{Bucket: aws.String(bucketName), Key: aws.String(fileName)})
		http.Error(w, "File not found (expired)", http.StatusNotFound)
		return
	}

	getInput := &s3.GetObjectInput{
		Bucket: aws.String(bucketName),
		Key:    aws.String(fileName),
	}

	getOutput, err := s3Client.GetObject(getInput)
	if err != nil {
		http.Error(w, "Error downloading file", http.StatusInternalServerError)
		return
	}
	defer getOutput.Body.Close()

	contentType := "application/octet-stream"
	if mtype := mimetype.Lookup(fileName); mtype != nil {
		contentType = mtype.String()
	} else if headOutput.ContentType != nil {
		contentType = *headOutput.ContentType
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Expires", "0")

	if isOneTime {
		w.Header().Set("X-One-Time-Download", "true")
	} else {
		w.Header().Set("X-Expiration-Download", "true")
		if !expires.IsZero() {
			w.Header().Set("X-Expiration-Time", expires.Format(time.RFC3339))
		}
	}

	io.Copy(w, getOutput.Body)

	if isOneTime {
		go func() {
			time.Sleep(100 * time.Millisecond)
			deleteInput := &s3.DeleteObjectInput{
				Bucket: aws.String(bucketName),
				Key:    aws.String(fileName),
			}
			_, err := s3Client.DeleteObject(deleteInput)
			if err != nil {
				log.Printf("[One-Time Download] Failed to delete file %s: %v", fileName, err)
			} else {
				log.Printf("[One-Time Download] Deleted file: %s", fileName)
			}
		}()
	}
}

func handleUpload(w http.ResponseWriter, r *http.Request) {
	// Each session consumes a single upload from the per-IP allowance.
	multipart := r.URL.Path == multipartPath || strings.HasPrefix(r.URL.Path, multipartPath+"/")
	start := multipart && r.URL.Path == multipartPath && r.Method == "POST"
	if uploadLimiter != nil && (!multipart || start) {
		clientIP := getClientIP(r)
		if allowed, retryAfter := uploadLimiter.Allow(clientIP); !allowed {
			log.Printf("[Rate Limit] Blocked upload from ip=%s", clientIP)
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
			w.WriteHeader(http.StatusTooManyRequests)
			fmt.Fprintf(w, "Upload rate limit exceeded. Please retry after %d seconds.\n", retryAfter)
			return
		}
	}

	if password != "" && !checkPassword(r) {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}
	defer r.Body.Close()
	if multipart && !start {
		handleMultipart(w, r)
		return
	}

	contentLength := r.ContentLength
	if contentLength > maxUploadSize {
		http.Error(w, fmt.Sprintf("Upload failed: file too large. Max size is %s.", formatBytes(maxUploadSize)), http.StatusRequestEntityTooLarge)
		return
	}
	limitedBody := http.MaxBytesReader(w, r.Body, maxUploadSize)

	expirationHeader := r.Header.Get("X-Expiration-Seconds")
	var expirationTime *time.Time
	var expirationSeconds int64
	hasExpiration := false
	expirationLimited := false

	if expirationHeader != "" {
		expSec, err := strconv.ParseInt(expirationHeader, 10, 64)
		if err == nil && expSec > 0 {
			hasExpiration = true
			expirationSeconds = expSec
			// Apply the server limit even for requests made outside the UI.
			if !allowLifetimeOverMaxAge && expirationSeconds > maxAgeForMultiDownload {
				expirationSeconds = maxAgeForMultiDownload
				expirationLimited = true
			}
			expTime := time.Now().Add(time.Duration(expirationSeconds) * time.Second)
			expirationTime = &expTime
		}
	}

	contentType := r.Header.Get("Content-Type")

	if contentType == "" {
		contentType = "application/octet-stream"
	}

	var ext string

	if r.Method == "POST" && !start {
		contentType = "text/plain; charset=utf-8"
		ext = ".txt"
	} else {
		baseContentType := sanitizeContentType(contentType)
		ext = determineExtension(baseContentType)
		if ext == "" {
			ext = determineExtension(contentType)
		}
		if ext == "" && baseContentType == "application/octet-stream" {
			ext = ".bin"
		}
		if baseContentType != "" {
			contentType = baseContentType
		}
	}

	if start {
		startMultipart(w, r, ext, contentType, expirationSeconds, expirationLimited)
		return
	}
	fileName := generateRandomID() + ext

	metadata := map[string]*string{
		"Uploadtime": aws.String(time.Now().Format(time.RFC3339)),
	}

	if hasExpiration {
		metadata["Onetime"] = aws.String("false")
		metadata["Expirationtime"] = aws.String(expirationTime.Format(time.RFC3339))
		metadata["Expirationseconds"] = aws.String(strconv.FormatInt(expirationSeconds, 10))
	} else {
		metadata["Onetime"] = aws.String("true")
	}

	// Stream directly into the SDK uploader.
	counter := &byteCounter{}
	bodyReader := io.TeeReader(limitedBody, counter)

	uploadInput := &s3manager.UploadInput{
		Bucket:      aws.String(bucketName),
		Key:         aws.String(fileName),
		Body:        bodyReader,
		ContentType: aws.String(contentType),
		Metadata:    metadata,
	}

	_, err := uploader.Upload(uploadInput)
	if err != nil {
		if isRequestBodyTooLarge(err) {
			http.Error(w, fmt.Sprintf("Upload failed: file too large. Max size is %s.", formatBytes(maxUploadSize)), http.StatusRequestEntityTooLarge)
			return
		}

		log.Printf("Upload error: %v", err)
		http.Error(w, fmt.Sprintf("Upload failed: %v", err), http.StatusInternalServerError)
		return
	}

	uploadedBytes := counter.Total()
	if uploadedBytes == 0 && contentLength > 0 {
		uploadedBytes = contentLength
	}
	clientIP := getClientIP(r)
	log.Printf("[Upload] key=%s size=%s ip=%s oneTime=%t", fileName, formatBytes(uploadedBytes), clientIP, !hasExpiration)

	uploadResponse(w, r, fileName, expirationSeconds, expirationLimited)
}

func formatDuration(seconds int64) string {
	var parts []string
	for _, unit := range []struct {
		seconds int64
		name    string
	}{{3600, "hour"}, {60, "minute"}, {1, "second"}} {
		count := seconds / unit.seconds
		seconds %= unit.seconds
		if count > 0 {
			name := unit.name
			if count != 1 {
				name += "s"
			}
			parts = append(parts, fmt.Sprintf("%d %s", count, name))
		}
	}
	return strings.Join(parts, " ")
}

func uploadResponse(w http.ResponseWriter, r *http.Request, key string, seconds int64, limited bool) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-One-Time-Upload", strconv.FormatBool(seconds == 0))
	fmt.Fprintf(w, "\n\n%s/%s\n\n", serverOrigin(r), key)
	if seconds == 0 {
		fmt.Fprintln(w, "This file can only be downloaded once. It will be deleted after download.")
		return
	}
	duration := formatDuration(seconds)
	fmt.Fprintf(w, "This file can be downloaded multiple times for %s.\n", duration)
	if limited {
		fmt.Fprintf(w, "Requested expiration exceeded the server limit and was reduced to %s.\n", duration)
	}
}

func cleanupExpiredFiles() {
	now := time.Now()
	log.Printf("[Scheduled Task] Start cleaning expired files, MAX_AGE: %ds", maxAge)

	deletedCount := 0
	checkedCount := 0

	listInput := &s3.ListObjectsV2Input{
		Bucket:  aws.String(bucketName),
		MaxKeys: aws.Int64(1000),
	}

	err := s3Client.ListObjectsV2Pages(listInput, func(page *s3.ListObjectsV2Output, lastPage bool) bool {
		for _, obj := range page.Contents {
			checkedCount++

			key := *obj.Key
			lastModified := *obj.LastModified
			if strings.HasPrefix(key, sessionPrefix) {
				if now.Sub(lastModified) < sessionTTL {
					continue
				}
			} else {
				info, err := s3Client.HeadObject(&s3.HeadObjectInput{Bucket: aws.String(bucketName), Key: obj.Key})
				if err != nil {
					log.Printf("[Scheduled Task] Error getting metadata for %s: %v", key, err)
					continue
				}
				expires := fileExpiration(info.Metadata, lastModified)
				if expires.IsZero() {
					uploaded, err := time.Parse(time.RFC3339, aws.StringValue(info.Metadata["Uploadtime"]))
					if err != nil {
						uploaded = lastModified
					}
					expires = uploaded.Add(time.Duration(maxAge) * time.Second)
				}
				if !now.After(expires) {
					continue
				}
			}
			_, err := s3Client.DeleteObject(&s3.DeleteObjectInput{Bucket: aws.String(bucketName), Key: obj.Key})
			if err == nil {
				deletedCount++
			}
		}
		return true
	})

	if err != nil {
		log.Printf("[Scheduled Task] Error during cleanup: %v", err)
		return
	}

	log.Printf("[Scheduled Task] Cleanup complete: checked %d files, deleted %d expired files", checkedCount, deletedCount)
}

func checkPassword(r *http.Request) bool {
	if password == "" {
		return true
	}

	authHeader := r.Header.Get("Authorization")
	if authHeader == "" {
		return false
	}

	if strings.HasPrefix(authHeader, "Basic ") {
		encoded := strings.TrimPrefix(authHeader, "Basic ")
		decoded, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			return false
		}
		parts := strings.SplitN(string(decoded), ":", 2)
		if len(parts) == 2 {
			return parts[1] == password
		}
	}

	return authHeader == password
}

func generateRandomID() string {
	const chars = "abcdefghijklmnopqrstuvwxyz0123456789"
	result := make([]byte, 6)
	for i := range result {
		result[i] = chars[rand.Intn(len(chars))]
	}
	return string(result)
}

func formatBytes(bytes int64) string {
	const unit = 1024
	if bytes < unit {
		return fmt.Sprintf("%dB", bytes)
	}
	div, exp := int64(unit), 0
	for n := bytes / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	sizes := []string{"B", "KB", "MB", "GB", "TB"}
	return fmt.Sprintf("%.2f%s", float64(bytes)/float64(div), sizes[exp+1])
}

// Multipart metadata is set before any bytes arrive. Start its lifetime at completion.
func fileExpiration(metadata map[string]*string, lastModified time.Time) time.Time {
	expires, err := time.Parse(time.RFC3339, aws.StringValue(metadata["Expirationtime"]))
	if err != nil {
		seconds := parseInt64(aws.StringValue(metadata["Expirationseconds"]), 0)
		if seconds <= 0 {
			return time.Time{}
		}
		expires = lastModified.Add(time.Duration(seconds) * time.Second)
	}
	return capExpirationTime(expires, metadata, lastModified)
}

// Apply the current limit to links created before a configuration change.
func capExpirationTime(expireAt time.Time, metadata map[string]*string, lastModified time.Time) time.Time {
	if allowLifetimeOverMaxAge {
		return expireAt
	}
	uploadTime := lastModified
	if metadata["Uploadtime"] != nil {
		if t, err := time.Parse(time.RFC3339, *metadata["Uploadtime"]); err == nil {
			uploadTime = t
		}
	}
	capAt := uploadTime.Add(time.Duration(maxAgeForMultiDownload) * time.Second)
	if capAt.Before(expireAt) {
		return capAt
	}
	return expireAt
}

func parseInt64(s string, defaultValue int64) int64 {
	if s == "" {
		return defaultValue
	}
	val, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return defaultValue
	}
	return val
}

func sanitizeContentType(contentType string) string {
	ct := strings.TrimSpace(contentType)
	if ct == "" {
		return ""
	}

	if mediaType, _, err := mime.ParseMediaType(ct); err == nil {
		return mediaType
	}

	if idx := strings.Index(ct, ";"); idx != -1 {
		return strings.TrimSpace(ct[:idx])
	}

	return ct
}

func determineExtension(contentType string) string {
	if contentType == "" {
		return ""
	}

	if exts, err := mime.ExtensionsByType(contentType); err == nil && len(exts) > 0 {
		return exts[0]
	}

	if m := mimetype.Lookup(contentType); m != nil {
		return m.Extension()
	}

	return ""
}

type byteCounter struct {
	total int64
}

func (c *byteCounter) Write(p []byte) (int, error) {
	c.total += int64(len(p))
	return len(p), nil
}

func (c *byteCounter) Total() int64 {
	return c.total
}

func isRequestBodyTooLarge(err error) bool {
	if err == nil {
		return false
	}

	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		return true
	}

	if awsErr, ok := err.(awserr.Error); ok {
		return isRequestBodyTooLarge(awsErr.OrigErr())
	}

	return false
}

func getClientIP(r *http.Request) string {
	// Prefer the address overwritten by a trusted proxy to an appended list.
	// Disable TRUST_PROXY_HEADERS when clients connect directly.
	if trustProxyHeaders {
		if realIP := r.Header.Get("X-Real-IP"); realIP != "" {
			return realIP
		}

		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			if len(parts) > 0 {
				if ip := strings.TrimSpace(parts[0]); ip != "" {
					return ip
				}
			}
		}
	}

	if ip, _, err := net.SplitHostPort(r.RemoteAddr); err == nil && ip != "" {
		return ip
	}

	return r.RemoteAddr
}

type rateLimiter struct {
	mu      sync.Mutex
	limit   int
	window  time.Duration
	entries map[string]*rateLimitEntry
}

type rateLimitEntry struct {
	count       int
	windowStart time.Time
}

func newRateLimiter(limit int, window time.Duration) *rateLimiter {
	rl := &rateLimiter{
		limit:   limit,
		window:  window,
		entries: make(map[string]*rateLimitEntry),
	}
	go rl.cleanupLoop()
	return rl
}

// Allow returns the wait in seconds when the current window is full.
func (rl *rateLimiter) Allow(ip string) (bool, int) {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := time.Now()
	entry, ok := rl.entries[ip]
	if !ok || now.Sub(entry.windowStart) >= rl.window {
		rl.entries[ip] = &rateLimitEntry{count: 1, windowStart: now}
		return true, 0
	}

	if entry.count >= rl.limit {
		retryAfter := int((rl.window - now.Sub(entry.windowStart) + time.Second - 1) / time.Second)
		if retryAfter < 1 {
			retryAfter = 1
		}
		return false, retryAfter
	}

	entry.count++
	return true, 0
}

// Discard expired windows so the map stays bounded.
func (rl *rateLimiter) cleanupLoop() {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()

	for range ticker.C {
		now := time.Now()
		rl.mu.Lock()
		for ip, entry := range rl.entries {
			if now.Sub(entry.windowStart) >= rl.window {
				delete(rl.entries, ip)
			}
		}
		rl.mu.Unlock()
	}
}
