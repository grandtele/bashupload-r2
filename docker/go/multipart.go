package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go/aws"
	"github.com/aws/aws-sdk-go/service/s3"
)

const (
	multipartPath       = "/api/multipart"
	sessionPrefix       = ".multipart/"
	sessionTTL          = 24 * time.Hour
	partSize      int64 = 16 << 20
)

// The bucket holds the immutable session so any replica can process a part.
type multipartSession struct {
	Key      string `json:"key"`
	UploadID string `json:"uploadId"`
	Size     int64  `json:"size"`
	Seconds  int64  `json:"seconds"`
	Limited  bool   `json:"limited"`
}

var tokenPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)
var etagPattern = regexp.MustCompile(`^[\x21-\x7e]{1,512}$`)

func startMultipart(w http.ResponseWriter, r *http.Request, ext, contentType string, seconds int64, limited bool) {
	size := parseInt64(r.Header.Get("X-Upload-Size"), 0)
	if size <= 0 {
		http.Error(w, "A positive X-Upload-Size in bytes is required.", http.StatusBadRequest)
		return
	}
	if size > maxUploadSize || size > partSize*10000 {
		http.Error(w, "File too large.", http.StatusRequestEntityTooLarge)
		return
	}
	var random [24]byte
	if _, err := rand.Read(random[:]); err != nil {
		http.Error(w, "Could not start upload.", http.StatusInternalServerError)
		return
	}
	token := hex.EncodeToString(random[:16])
	key := hex.EncodeToString(random[16:]) + ext
	metadata := map[string]*string{"Onetime": aws.String(strconv.FormatBool(seconds == 0))}
	if seconds > 0 {
		metadata["Expirationseconds"] = aws.String(strconv.FormatInt(seconds, 10))
	}
	bucket := aws.String(bucketName)
	upload, err := s3Client.CreateMultipartUploadWithContext(r.Context(), &s3.CreateMultipartUploadInput{
		Bucket: bucket, Key: &key, ContentType: &contentType, Metadata: metadata,
	})
	if err != nil {
		http.Error(w, "Could not start upload.", http.StatusBadGateway)
		return
	}
	session := multipartSession{Key: key, UploadID: *upload.UploadId, Size: size, Seconds: seconds, Limited: limited}
	data, _ := json.Marshal(session)
	_, err = s3Client.PutObjectWithContext(r.Context(), &s3.PutObjectInput{
		Bucket: bucket, Key: aws.String(sessionPrefix + token), Body: bytes.NewReader(data),
	})
	if err != nil {
		s3Client.AbortMultipartUpload(&s3.AbortMultipartUploadInput{Bucket: bucket, Key: &key, UploadId: upload.UploadId})
		http.Error(w, "Could not save upload session.", http.StatusBadGateway)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusCreated)
	fmt.Fprintf(w, "%s %d\n", token, partSize)
}

func handleMultipart(w http.ResponseWriter, r *http.Request) {
	token := r.Header.Get("X-Upload-Token")
	if !tokenPattern.MatchString(token) {
		http.Error(w, "Invalid upload token.", http.StatusBadRequest)
		return
	}
	bucket := aws.String(bucketName)
	name := aws.String(sessionPrefix + token)
	object, err := s3Client.GetObjectWithContext(r.Context(), &s3.GetObjectInput{Bucket: bucket, Key: name})
	if err != nil {
		http.Error(w, "Upload session not found.", http.StatusNotFound)
		return
	}
	defer object.Body.Close()
	var session multipartSession
	if time.Since(aws.TimeValue(object.LastModified)) >= sessionTTL || json.NewDecoder(object.Body).Decode(&session) != nil {
		http.Error(w, "Invalid or expired upload session.", http.StatusNotFound)
		return
	}
	if r.Method == "DELETE" {
		_, err = s3Client.AbortMultipartUploadWithContext(r.Context(), &s3.AbortMultipartUploadInput{
			Bucket: bucket, Key: &session.Key, UploadId: &session.UploadID,
		})
		if err != nil {
			http.Error(w, "Could not cancel upload.", http.StatusBadGateway)
			return
		}
		s3Client.DeleteObject(&s3.DeleteObjectInput{Bucket: bucket, Key: name})
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if session.Size > maxUploadSize {
		http.Error(w, "File too large.", http.StatusRequestEntityTooLarge)
		return
	}
	count := (session.Size + partSize - 1) / partSize
	if r.Method == "PUT" {
		number := parseInt64(strings.TrimPrefix(r.URL.Path, multipartPath+"/"), 0)
		if number < 1 || number > count || r.ContentLength != min(partSize, session.Size-(number-1)*partSize) {
			http.Error(w, "Incorrect part number or size.", http.StatusBadRequest)
			return
		}
		// The SDK needs a seekable reader for retries. Buffer at most one part.
		data := make([]byte, r.ContentLength)
		if _, err := io.ReadFull(r.Body, data); err != nil {
			http.Error(w, "Incomplete part.", http.StatusBadRequest)
			return
		}
		part, err := s3Client.UploadPartWithContext(r.Context(), &s3.UploadPartInput{
			Bucket: bucket, Key: &session.Key, UploadId: &session.UploadID, PartNumber: &number, Body: bytes.NewReader(data),
		})
		if err != nil {
			http.Error(w, "Part upload failed.", http.StatusBadGateway)
			return
		}
		fmt.Fprintln(w, *part.ETag)
		return
	}
	if r.Method != "POST" || r.URL.Path != multipartPath+"/complete" {
		http.Error(w, "Invalid upload operation.", http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, count*513))
	if err != nil {
		http.Error(w, "Part list too large.", http.StatusRequestEntityTooLarge)
		return
	}
	tags := strings.Split(strings.TrimSpace(string(body)), "\n")
	if int64(len(tags)) != count {
		http.Error(w, "Incomplete part list.", http.StatusBadRequest)
		return
	}
	parts := make([]*s3.CompletedPart, len(tags))
	for i, tag := range tags {
		if !etagPattern.MatchString(tag) {
			http.Error(w, "Invalid part list.", http.StatusBadRequest)
			return
		}
		parts[i] = &s3.CompletedPart{PartNumber: aws.Int64(int64(i + 1)), ETag: aws.String(tag)}
	}
	_, err = s3Client.CompleteMultipartUploadWithContext(r.Context(), &s3.CompleteMultipartUploadInput{
		Bucket: bucket, Key: &session.Key, UploadId: &session.UploadID, MultipartUpload: &s3.CompletedMultipartUpload{Parts: parts},
	})
	if err != nil {
		http.Error(w, "Could not complete upload.", http.StatusBadGateway)
		return
	}
	s3Client.DeleteObject(&s3.DeleteObjectInput{Bucket: bucket, Key: name})
	uploadResponse(w, r, session.Key, session.Seconds, session.Limited)
}
