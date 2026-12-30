# BashUpload

Share files and text temporarily from the command line or a browser.

## Quick Start

The examples use a local instance at `http://localhost:3000`. Replace this URL with your internal service address.

```sh
# Upload a file
curl http://localhost:3000 -T file.txt

# Upload text content (saved as .txt file)
curl http://localhost:3000 -d "Your long text content here"

# Upload with custom expiration time (86400 seconds = 24 hours, allows multiple downloads)
curl -H "X-Expiration-Seconds: 86400" http://localhost:3000 -T file.txt
```

Use `alias` in bash to set quick upload

```sh
alias bashupload='curl http://localhost:3000 -T'
alias bashuploadtext='curl http://localhost:3000 -d'
alias bashuploadexpire='curl -H "X-Expiration-Seconds: 3600" http://localhost:3000 -T'
bashupload file.txt              # Returns a direct download link
bashuploadtext "your text here"  # Upload text content
bashuploadexpire file.txt        # Returns URL with 1 hour expiration
```

To make the alias persistent, add it to your shell configuration file.

```sh
echo "alias bashupload='curl http://localhost:3000 -T'" >> ~/.bashrc
echo "alias bashuploadtext='curl http://localhost:3000 -d'" >> ~/.bashrc
echo "alias bashuploadexpire='curl -H \"X-Expiration-Seconds: 3600\" http://localhost:3000 -T'" >> ~/.bashrc
source ~/.bashrc
```

## Large files and HTTP 413

A proxy can reject a single `curl -T` request before it reaches the application. `MAX_UPLOAD_SIZE` limits the complete file. Raising it does not change the proxy's per-request limit.

The browser sends files larger than 16 MiB in parts automatically. For the command line, download `upload.sh` from your updated server, review it and run it with Bash and curl.

```sh
server=http://localhost:3000
curl -fsS "$server/upload.sh" -o upload.sh
bash upload.sh "$server" /tmp/opt.tar.gz

# Optional multi-download link, valid for one hour
BASHUPLOAD_EXPIRATION=3600 bash upload.sh "$server" /tmp/opt.tar.gz
```

With a server password, set `BASHUPLOAD_PASSWORD` in the environment. The script stores one part at a time in a private temporary directory. It retries individual parts on transient errors. Keep the source file unchanged until it prints the download link. A cancelled upload must be restarted.

Each part is at most 16 MiB. Allow at least that request size through the proxy. Both server versions use the existing bucket for multipart uploads. A session counts as one upload. Password checks apply to every step, and link lifetime starts when the file is assembled. Sessions expire after 24 hours. Keep the bucket private, retain a lifecycle rule for incomplete multipart uploads and, if `NO_CLEANUP=true`, remove stale `.multipart/` entries after 24 hours in your external cleanup job.

## Browser Upload

- Drag & drop files or click to select files
- Set custom expiration time for files
- Direct download links
- No registration required

The browser interface includes [help and command examples](public/help.html) at `/help`, [terms and reporting instructions](public/disclaimer.html) at `/disclaimer` and a [privacy notice](public/privacy.html) at `/privacy`. These pages are accessible without the upload password. Review the wording for your organization before rollout. Set `CONTACT_EMAIL` to a public support mailbox to enable email links. If it is unset, Contact points to the internal reporting instructions.

## Features

- Simple command-line interface
- Quick text sharing
- Browser-based drag & drop upload
- No registration required
- Direct download links
- Privacy-focused: Files are automatically deleted after download
- Secure file storage with one-time download
- Custom expiration time support: Set file expiration to allow multiple downloads within specified time
- Supports files up to 5 GiB in size (self-hosting can adjust this limit)
- Support password setting for self-hosting
- Per-IP upload rate limiting (default: 10 uploads per minute) to prevent abuse

**Privacy Notice:** For your privacy and security, files are automatically deleted from our servers immediately after they are downloaded. Each file can only be downloaded once, **unless you set an expiration time**. When an expiration time is set, the file can be downloaded multiple times until it expires. Make sure to save the file locally after downloading, as the link will no longer work after the first download (for one-time downloads) or after expiration (for time-limited downloads).

## Configuration

`MAX_UPLOAD_SIZE` is in bytes (default is 5 GiB), and `MAX_AGE` is in seconds (default is 1 hour). You can adjust these values as needed.

`MAX_AGE_FOR_MULTIDOWNLOAD` is the maximum expiration time allowed for multiple downloads in seconds (default is 86400, which is 24 hours). Users can set custom expiration times up to this limit. This limit is enforced server-side: expiration times exceeding it (e.g. sent directly via `X-Expiration-Seconds`) are automatically reduced to this value unless `ALLOW_LIFETIME_OVER_MAX_AGE` is `true`.

`PASSWORD` environment variable is the password that must be provided for upload and download. If password protection is not needed, it can be left blank.

Uploads are rate-limited per client IP (default: 10 uploads per 60 seconds; requests over the limit receive HTTP 429). The Worker version configures this via the `[[ratelimits]]` binding in `wrangler.toml` (remove the binding to disable it). The Docker versions use the `UPLOAD_RATE_LIMIT` / `UPLOAD_RATE_LIMIT_WINDOW` environment variables (`UPLOAD_RATE_LIMIT=0` disables), plus `TRUST_PROXY_HEADERS=false` when the service is exposed directly without a reverse proxy.

## Advanced Features

### Custom Expiration Time

You can set a custom expiration time for uploaded files by using the `X-Expiration-Seconds` header. This allows the file to be downloaded multiple times until it expires, after which it will be automatically deleted.

Example:
```sh
# Set 1-hour expiration (file can be downloaded multiple times for 1 hour)
curl -H "X-Expiration-Seconds: 3600" http://localhost:3000 -T file.txt

# Set 24-hour expiration
curl -H "X-Expiration-Seconds: 86400" http://localhost:3000 -T file.txt

# Set 7-day expiration
curl -H "X-Expiration-Seconds: 604800" http://localhost:3000 -T file.txt
```

**Important Notes:**
- Without expiration time, files can only be downloaded once (one-time download)
- With expiration time, files can be downloaded multiple times until expiration
- The maximum allowed expiration time is controlled by `MAX_AGE_FOR_MULTIDOWNLOAD` (default: 24 hours)
- Browser upload also supports setting expiration times through the UI

### Quick Text Sharing

You can quickly share long text snippets, code, logs, or any text content without creating a file first. Simply use `curl -d` to upload text directly, and it will be saved as a `.txt` file.

Example:
```sh
# Share a quick text snippet
curl http://localhost:3000 -d "Here's the error message I'm getting..."

# Share code snippet
curl http://localhost:3000 -d "$(cat script.sh)"

# Share command output
curl http://localhost:3000 -d "$(ls -la)"

# Share with expiration time for multiple views
curl -H "X-Expiration-Seconds: 3600" http://localhost:3000 -d "Meeting notes for today..."
```

### Password Protection

To enable password protection, set the `PASSWORD` environment variable. When PASSWORD is set, both uploads and downloads will require the password to be provided in the Authorization header.

Example with curl:
```sh
# Upload with password
curl -H "Authorization: yourpassword" http://localhost:3000 -T file.txt

# Download with password
curl -H "Authorization: yourpassword" http://localhost:3000/yourfile.txt -o downloaded.txt
```

Setting an alias with a password:
```sh
echo "alias bashupload='curl -H \"Authorization: yourpassword\" http://localhost:3000 -T'" >> ~/.bashrc
source ~/.bashrc
```
