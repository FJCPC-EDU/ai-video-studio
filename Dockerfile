FROM node:24-bookworm-slim AS web-build
WORKDIR /app
COPY package.json ./
RUN npm install --no-package-lock
COPY tsconfig.json vite.config.ts ./
COPY web ./web
RUN npm run build

FROM rust:1-bookworm AS rust-build
WORKDIR /app
COPY Cargo.toml ./
COPY src ./src
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/* && useradd --system --create-home studio && mkdir -p /data && chown studio:studio /data
WORKDIR /app
COPY --from=rust-build /app/target/release/studio /usr/local/bin/studio
COPY --from=web-build /app/dist ./dist
ENV STUDIO_BIND=0.0.0.0:8787 STUDIO_WEB=/app/dist STUDIO_TOOLS=/usr/bin STUDIO_DATA=/data
VOLUME ["/data"]
EXPOSE 8787
USER studio
CMD ["studio"]
