# BashUpload for Go

This server uses the S3 API to store temporary files in R2. The Go binary embeds the browser interface and the Bash upload script from `public/`. The multi-stage Docker build runs the binary as an unprivileged user on Alpine Linux.

## Quick start

Create a private bucket and obtain the account ID and a pair of access keys with read and write permissions for that bucket. Copy the environment template and enter these values in `.env`.

```sh
cd docker/go
cp .env.example .env
```

```dotenv
R2_ACCOUNT_ID=your_account_id
R2_ACCESS_KEY_ID=your_access_key_id
R2_SECRET_ACCESS_KEY=your_secret_access_key
R2_BUCKET_NAME=your_bucket_name
```

Start the service, check the logs and test both upload modes.

```sh
docker compose up -d --build
docker compose logs -f bashupload-go
```

```sh
curl http://localhost:3000 -T test.txt
curl -H 'X-Expiration-Seconds: 3600' http://localhost:3000 -T test.txt
bash public/upload.sh http://localhost:3000 /tmp/opt.tar.gz
```

The browser at `http://localhost:3000` automatically splits large files. See the [large file instructions](../../README.md#large-files-and-http-413) for the command line and proxy requirements. Direct uploads stream through the SDK. Multipart uploads buffer at most one 16 MiB part per active request so the SDK can retry it.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `MAX_UPLOAD_SIZE` | `5368709120` | Maximum complete file size in bytes |
| `MAX_AGE` | `3600` | Lifetime of an unused one-time link in seconds |
| `MAX_AGE_FOR_MULTIDOWNLOAD` | `86400` | Maximum lifetime of a multi-download link in seconds |
| `ALLOW_LIFETIME_OVER_MAX_AGE` | `false` | Allow requested lifetimes above the multi-download limit |
| `NO_CLEANUP` | `false` | Disable the cleanup job that runs every five minutes |
| `PASSWORD` | empty | Require a shared password for upload and download |
| `CONTACT_EMAIL` | empty | Public mailbox for support and abuse reports. Leave empty to show internal contact instructions. |
| `PORT` | `3000` | HTTP port inside the server process |
| `UPLOAD_RATE_LIMIT` | `10` | Uploads per IP per window, or `0` to disable |
| `UPLOAD_RATE_LIMIT_WINDOW` | `60` | Window length in seconds |
| `TRUST_PROXY_HEADERS` | `true` | Use the client IP and scheme supplied by a trusted proxy |

Set `TRUST_PROXY_HEADERS=false` when clients connect directly. When using a reverse proxy, configure it to overwrite the client IP and scheme headers. Keep `.env` private and expose only the ports you need.

## Local development and builds

Export the four storage variables in your shell before running the application. The server does not read `.env` automatically outside Compose.

```sh
go mod download
go test ./...
go run .
go build -o bashupload .
```

Run `air` from `docker/go` for live reloading if you have it installed. To cross-compile, choose the operating system and CPU architecture.

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o bashupload-linux-amd64 .
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -o bashupload-linux-arm64 .
CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 go build -o bashupload-darwin-amd64 .
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -o bashupload-windows-amd64.exe .
```

Build and run a container manually from `docker/go`.

```sh
docker build -t bashupload-go:latest .
docker run -d --name bashupload-go -p 3000:3000 --env-file .env bashupload-go:latest
```

## Reverse proxy and TLS

```nginx
upstream bashupload {
    server localhost:3000;
    keepalive 32;
}

server {
    listen 80;
    server_name bashupload.example.com;
    client_max_body_size 5G;
    client_body_timeout 300s;

    location / {
        proxy_pass http://bashupload;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

Enable TLS with `certbot --nginx -d bashupload.example.com` or configure your existing certificate. For load balancing, use the same bucket and configuration on each replica. Requests from a single upload may reach different replicas. IP rate limits are local to each process.

```nginx
upstream bashupload {
    least_conn;
    server localhost:3001;
    server localhost:3002;
    keepalive 64;
}
```

## Operations and troubleshooting

```sh
docker compose ps
docker compose logs --tail=100 bashupload-go
docker stats bashupload-go
docker inspect bashupload-go | grep -A 10 Health
```

- For storage errors, check the account ID, bucket name, credentials and network connectivity from inside the container.
- For HTTP 413, check both the application and proxy limits. Use `upload.sh` if the file exceeds a single request limit.
- For memory pressure, review concurrent transfers and `deploy.resources` in `docker-compose.yml`. The example limits the container to two CPUs and 512 MiB. Go also supports `GOMAXPROCS` and `GOGC` for runtime tuning.
- To benchmark downloads, create a multi-download link and use it for repeated requests. One-time links disappear after their first use.
- To update the service, rebuild and restart with `docker compose up -d --build`. When migrating from another version, keep the storage credentials, bucket and retention settings consistent. Verify uploads and downloads before switching traffic.

See the [project license](../../LICENSE).
