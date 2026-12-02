FROM golang:1.22-alpine AS builder
WORKDIR /app
COPY go.mod ./
# 2026-12-02 W17-A: go.sum generated at build time (network required).
# If network is unavailable, build with --build-arg GONOSUMDB=* or vendor modules.
RUN go mod tidy && go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -o event-bridge ./cmd

FROM alpine:3.19
RUN apk --no-cache add ca-certificates
WORKDIR /app
COPY --from=builder /app/event-bridge .
EXPOSE 8080
CMD ["./event-bridge"]
