# Build from the repository root:
#   docker build -f reference-server/Dockerfile -t omp-server .
FROM node:22-alpine AS deps
WORKDIR /app/cli
COPY cli/package.json cli/package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/cli/node_modules ./cli/node_modules
COPY cli/package.json ./cli/package.json
COPY cli/src ./cli/src
COPY spec/schemas ./spec/schemas
COPY reference-server/package.json ./reference-server/package.json
COPY reference-server/src ./reference-server/src
COPY reference-server/bin ./reference-server/bin
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
# Plain HTTP inside the container: a TLS 1.3 terminator must sit in front.
ENV OMP_ALLOW_PLAINTEXT=1
CMD ["node", "reference-server/bin/omp-server.js", "--data", "/data", "--host", "0.0.0.0", "--port", "3000"]
