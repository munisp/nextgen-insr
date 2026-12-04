# ledger-gateway — multi-stage build (W4-B item 1, 2026-11-30).
# tigerbeetle-go links a precompiled C client library (cgo), so the runtime
# image needs glibc — distroless cc (not static).
FROM golang:1.26-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=1 go build -trimpath -ldflags="-s -w" -o /out/ledger-gateway ./cmd/server

# Runtime: non-root, minimal. distroless/cc ships glibc for the cgo client.
FROM gcr.io/distroless/cc-debian12:nonroot
USER nonroot:nonroot
COPY --from=build /out/ledger-gateway /usr/local/bin/ledger-gateway
EXPOSE 3101
# Config via env only (see cmd/server/main.go). TB_ADDRESSES is required
# in every real deployment; the default is single-node localhost.
ENTRYPOINT ["/usr/local/bin/ledger-gateway"]
