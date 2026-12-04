# mojaloop-settlement-sidecar — multi-stage (T-W1-1, 2026-11-30).
# stdlib-only → fully static binary on distroless static (non-root).
FROM golang:1.26-bookworm AS build
WORKDIR /src
COPY go.mod ./
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/mojaloop-settlement-sidecar .

FROM gcr.io/distroless/static-debian12:nonroot
USER nonroot:nonroot
COPY --from=build /out/mojaloop-settlement-sidecar /usr/local/bin/mojaloop-settlement-sidecar
EXPOSE 8050
ENTRYPOINT ["/usr/local/bin/mojaloop-settlement-sidecar"]
