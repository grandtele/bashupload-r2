# Check the working directory
if [ "$(basename "$PWD")" != "go" ]; then
  echo "Run this script from the docker/go directory."
  exit 1
fi

# Build the container images
docker buildx build --platform linux/amd64,linux/arm64 \
  -f Dockerfile \
  -t dulljz/bashupload-go:latest \
  --push \
  .
