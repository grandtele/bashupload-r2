# Bashupload Helm Chart

Deploy the BashUpload file sharing service on Kubernetes using Helm.

## Features

- **DaemonSet** runs one instance per eligible node.
- **Nginx sidecar** terminates TLS and proxies requests on host ports 80 and 443.
- **cert-manager** requests wildcard certificates from Let's Encrypt.
- **DNS-01** validates ownership using the configured DNS API.

## Quick start

Install cert-manager first. Run the following commands from the project root.

### Option 1. Use a values file

```bash
# Create a values file
cat > my-values.yaml <<EOF
r2:
  accountId: "your-account-id"
  accessKeyId: "your-access-key"
  secretAccessKey: "your-secret-key"
  bucketName: "bashupload"

tls:
  clusterIssuer:
    email: "your-email@example.com"
    cloudflare:
      apiToken: "your-cloudflare-api-token"
EOF

# Install the chart
helm install bashupload ./charts/bashupload -f my-values.yaml
```

### Option 2. Use --set

Pass configuration values on the command line.

```bash
helm install bashupload ./charts/bashupload \
  --set r2.accountId="your-account-id" \
  --set r2.accessKeyId="your-access-key" \
  --set r2.secretAccessKey="your-secret-key" \
  --set r2.bucketName="bashupload" \
  --set tls.clusterIssuer.email="your-email@example.com" \
  --set tls.clusterIssuer.cloudflare.apiToken="your-cloudflare-api-token"
```

## Configuration

| Parameter | Description | Default |
|------|------|--------|
| `r2.accountId` | Account ID | `""` |
| `r2.accessKeyId` | R2 Access Key ID | `""` |
| `r2.secretAccessKey` | R2 Secret Access Key | `""` |
| `r2.bucketName` | Bucket name | `"bashupload"` |
| `config.maxUploadSize` | Maximum upload size in bytes | `"5368709120"` |
| `config.maxAge` | Maximum lifetime in seconds | `"3600"` |
| `config.uploadRateLimit` | Uploads per IP per window, or `"0"` to disable | `"10"` |
| `config.uploadRateLimitWindow` | Rate limit window in seconds | `"60"` |
| `config.trustProxyHeaders` | Trust proxy headers for the client IP. Keep `"true"` with the Nginx sidecar. | `"true"` |
| `tls.clusterIssuer.email` | Let's Encrypt email | `"example@example.com"` |
| `nodeAffinity.excludeNodes` | List of nodes to exclude | `[]` |

See [values.yaml](./values.yaml) for all settings.

### Node scheduling

By default, the DaemonSet runs on all eligible nodes, including control plane nodes.

Use `nodeAffinity.excludeNodes` to exclude specific nodes.

```bash
# Exclude one node
helm install bashupload ./charts/bashupload \
  --set nodeAffinity.excludeNodes[0]="control-plane-node"

# Exclude multiple nodes
helm install bashupload ./charts/bashupload \
  --set nodeAffinity.excludeNodes[0]="node1" \
  --set nodeAffinity.excludeNodes[1]="node2"
```

Alternatively, add these settings to the values file.

```yaml
nodeAffinity:
  excludeNodes:
    - control-plane-node
    - another-node
```


## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                Public DNS (multiple A records)          │
└─────────────────────────┬───────────────────────────────┘
                          │
          ┌───────────────┼───────────────┐
          ▼               ▼               ▼
     ┌─────────┐     ┌─────────┐     ┌─────────┐
     │ Worker1 │     │ Worker2 │     │ Worker3 │
     │ ┌─────┐ │     │ ┌─────┐ │     │ ┌─────┐ │
     │ │Nginx│ │     │ │Nginx│ │     │ │Nginx│ │
     │ │:443 │ │     │ │:443 │ │     │ │:443 │ │
     │ └──┬──┘ │     │ └──┬──┘ │     │ └──┬──┘ │
     │    ▼    │     │    ▼    │     │    ▼    │
     │ ┌─────┐ │     │ ┌─────┐ │     │ ┌─────┐ │
     │ │ App │ │     │ │ App │ │     │ │ App │ │
     │ │:3000│ │     │ │:3000│ │     │ │:3000│ │
     │ └─────┘ │     │ └─────┘ │     │ └─────┘ │
     └─────────┘     └─────────┘     └─────────┘
```

## License

See the [project license](../../LICENSE).
