# Build the upstream AGPL-3.0 FileStreamBot with the small ReelRelay bridge patch.
FROM golang:1.25-alpine AS build
RUN apk add --no-cache git python3
ARG FSB_COMMIT=ba7c6f60b8eed6120ffcebe85322b81205712004
RUN git clone https://github.com/EverythingSuckz/TG-FileStreamBot.git /src \
    && cd /src && git checkout "$FSB_COMMIT"
WORKDIR /src
COPY streaming/patch-fsb.py /tmp/patch-fsb.py
RUN python3 /tmp/patch-fsb.py /src \
    && go build -trimpath -ldflags="-s -w" -o /out/fsb ./cmd/fsb

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata
COPY --from=build /out/fsb /usr/local/bin/fsb
WORKDIR /data
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/fsb", "run"]
