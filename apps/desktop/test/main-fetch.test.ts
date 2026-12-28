// Main's fetch, as main/index.ts installs it before anything else. A server that declares more
// content codings than fetch takes and closes before the body fails that request like an
// unreachable one; nothing escapes afterwards, and the next request is answered. A long answer over
// https keeps coming for as long as the server sends, however far away it is.
import { once } from "node:events";
import { createSecureServer } from "node:http2";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { describe, expect, it } from "vitest";
import "../src/main/fetch.ts";
import { selfSigned } from "./fake-cast-receiver.ts";

describe("Main's fetch", () => {
  it("fails an answer with more than five content codings that ends before its body, and goes on", async () => {
    // One request per connection: /codings gets six content codings, a length and no body.
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (head) => {
        socket.end(
          head.toString("latin1").startsWith("GET /codings ")
            ? "HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Encoding: gzip,gzip,gzip,gzip,gzip,gzip\r\nConnection: close\r\n\r\n"
            : "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK",
        );
      });
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      await expect(fetch(`${origin}/codings`)).rejects.toThrow(TypeError);
      // What a stream left behind would throw as the socket closes, a moment later.
      await delay(250);
      expect(await (await fetch(`${origin}/`)).text()).toBe("OK");
    } finally {
      server.close();
    }
  });

  it("receives a long https answer without the server waiting to hear back", async () => {
    // A server that offers HTTP/2 and HTTP/1.1, behind a line so long that nothing the app sends
    // after its request arrives. An answer that stops until the app asks for more never ends.
    const size = 8 * 1024 * 1024;
    const { key, cert } = selfSigned("localhost");
    const trusted = getCACertificates("default");
    const sockets = new Set<Socket>();
    let asked = false;

    const server = createSecureServer({ key, cert, allowHTTP1: true }, (_request, response) => {
      asked = true;
      response.end(Buffer.alloc(size));
    });

    const line = createServer((app) => {
      const provider = connect((server.address() as AddressInfo).port, "127.0.0.1");

      for (const socket of [app, provider]) {
        sockets.add(socket);
        socket.on("error", () => {});
      }

      provider.pipe(app);
      app.on("data", (chunk) => {
        if (!asked) provider.write(chunk);
      });
    });

    try {
      setDefaultCACertificates([...trusted, cert]);
      server.listen(0, "127.0.0.1");
      line.listen(0, "127.0.0.1");
      await Promise.all([once(server, "listening"), once(line, "listening")]);

      // Only an answer that stopped waits for this.
      const signal = AbortSignal.timeout(10_000);
      const { port } = line.address() as AddressInfo;
      const { body } = await fetch(`https://localhost:${port}/`, { signal });
      let received = 0;

      try {
        for await (const chunk of body!) received += chunk.length;
      } catch (cause) {
        if (!signal.aborted) throw cause;
      }

      expect(received).toBe(size);
    } finally {
      setDefaultCACertificates(trusted);

      for (const socket of sockets) socket.destroy();
      line.close();
      server.close();
    }
  }, 20_000);
});
