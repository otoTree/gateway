import type { FastifyReply } from "fastify";

export async function writeSse(reply: FastifyReply, chunks: unknown[], doneMarker = "[DONE]") {
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });

  for (const chunk of chunks) {
    reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  reply.raw.write(`data: ${doneMarker}\n\n`);
  reply.raw.end();
}

export async function writeAnthropicEvents(reply: FastifyReply, events: Array<{ event: string; data: unknown }>) {
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });

  for (const item of events) {
    reply.raw.write(`event: ${item.event}\n`);
    reply.raw.write(`data: ${JSON.stringify(item.data)}\n\n`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  reply.raw.end();
}
