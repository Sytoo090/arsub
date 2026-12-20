FROM node:20-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json server.js glossary.txt ./
ENV PORT=7000
EXPOSE 7000
CMD ["node", "server.js"]
