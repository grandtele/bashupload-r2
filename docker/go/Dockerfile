FROM --platform=$BUILDPLATFORM golang:1.21-alpine AS builder

ARG TARGETOS
ARG TARGETARCH
ARG BUILDPLATFORM

WORKDIR /build

# Install build dependencies
RUN apk add --no-cache git

# Copy Go module files
COPY go.mod go.sum* ./

# Download dependencies
RUN go mod download

# Copy source files
COPY main.go multipart.go ./

# Copy embedded static assets
COPY public/ ./public/

# Build a statically linked binary
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-amd64} \
  go build -a -installsuffix cgo -ldflags="-w -s" -o bashupload .

# Use a minimal runtime image
FROM alpine:latest

# Install CA certificates for HTTPS requests
RUN apk --no-cache add ca-certificates wget

WORKDIR /app

# Copy the compiled binary
COPY --from=builder /build/bashupload .

# Create an unprivileged user
RUN addgroup -g 1000 appuser && \
    adduser -D -u 1000 -G appuser appuser && \
    chown -R appuser:appuser /app

USER appuser

# Expose the application port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://localhost:3000/ || exit 1

# Run the application
ENTRYPOINT ["/app/bashupload"]
