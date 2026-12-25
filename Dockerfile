FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS dependencies
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM dependencies AS test
COPY *.js ./
COPY test ./test
RUN npm test && touch /tests-passed

FROM dependencies AS production
COPY --from=test /tests-passed /tmp/tests-passed
COPY *.js ./
USER node
EXPOSE 3000
CMD ["node", "server.js"]
