FROM node:22-slim
# bgb.min.js is the game engine, bots and CLI in one bundled file. It is built from the private engine
# checkouts with scripts/harbor-bundle.sh and is not committed to this repository.
COPY bgb.min.js task.json /opt/bgb/
RUN printf '#!/bin/sh\nexec node /opt/bgb/bgb.min.js "$@"\n' > /usr/local/bin/bgb && chmod +x /usr/local/bin/bgb \
    && mkdir -p /var/lib/bgb /app
WORKDIR /app
