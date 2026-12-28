// The catalogue worker's fetch, in the thread the app starts, with globals of its own: nothing this
// file imports changes what it speaks. A list from a far https server keeps coming for 10 MB before
// the server has to hear back, the short lists beside it still arrive then, and a refresh asks for
// its four lists over one connection.
import { once } from "node:events";
import { createSecureServer, type Http2ServerResponse } from "node:http2";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { expect, inject, it } from "vitest";
import type { WorkerReply, WorkerRequest, WorkerSetup } from "../src/main/ondemand/protocol.ts";
import { selfSigned } from "./fake-cast-receiver.ts";
import { tempDir } from "./support.ts";

/** How much of one list a server may send before it hears that some arrived. */
const WINDOW = 10 * 1024 * 1024;

it("gets 10 MB of a list, and the lists beside it, before a far https server hears back", async () => {
  const { key, cert } = selfSigned("localhost");
  const film = { stream_id: 1, name: "Far film", category_id: "1", plot: "x".repeat(WINDOW) };
  const films = JSON.stringify([film]);
  const asked: { readonly films: boolean; readonly response: Http2ServerResponse }[] = [];
  const sockets = new Set<Socket>();
  const allArrived = Promise.withResolvers<"all arrived">();
  let connections = 0;

  // It offers HTTP/2 and HTTP/1.1. Once all four lists are asked for, it sends the films until their
  // window is full, then the short lists.
  const provider = createSecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
    asked.push({ films: request.url.includes("get_vod_streams"), response });

    if (asked.length < 4) return;
    const short = asked.filter((each) => !each.films);
    const long = asked.find((each) => each.films)!.response;
    long.write(films.slice(0, WINDOW), () => {
      let left = short.length;

      for (const each of short)
        each.response.end("[]", () => {
          if (--left === 0) allArrived.resolve("all arrived");
        });
    });
    long.end(films.slice(WINDOW));
  });

  // A line so long that what the worker sends after that is still under way, until `hearBack`.
  const underWay: (() => void)[] = [];
  let heard = false;

  const hearBack = () => {
    heard = true;

    for (const deliver of underWay.splice(0)) deliver();
  };

  const line = createServer((app) => {
    connections++;
    const far = connect((provider.address() as AddressInfo).port, "127.0.0.1");

    for (const socket of [app, far]) {
      sockets.add(socket);
      socket.on("error", () => {});
    }

    far.pipe(app);
    app.on("data", (chunk) => {
      if (heard || asked.length < 4) far.write(chunk);
      else underWay.push(() => far.write(chunk));
    });
  });

  const dir = await tempDir();
  const entry = inject("catalogueWorker");

  const url = entry
    ? pathToFileURL(entry)
    : new URL("../src/main/ondemand/catalogue-worker.ts", import.meta.url);

  const setup: WorkerSetup = {
    metadataPath: join(dir, "metadata.json.gz"),
    userAgent: "test",
    tmdb: null,
  };

  // The thread trusts the provider's certificate, then runs the worker as the app does.
  const worker = new Worker(
    `const tls = require("node:tls");
    const { workerData } = require("node:worker_threads");
    tls.setDefaultCACertificates([...tls.getCACertificates("default"), workerData.cert]);
    import(${JSON.stringify(url.href)});`,
    { eval: true, workerData: { ...setup, cert } },
  );

  try {
    provider.listen(0, "127.0.0.1");
    line.listen(0, "127.0.0.1");
    await Promise.all([once(provider, "listening"), once(line, "listening")]);
    const { port } = line.address() as AddressInfo;

    const request: WorkerRequest = {
      id: 1,
      method: "refresh",
      args: {
        subscriptionId: "saved",
        key: "account",
        dir,
        revision: 1,
        account: {
          kind: "xtream",
          server: `https://localhost:${port}`,
          username: "demo",
          password: "demo",
        },
      },
      interfaceLanguage: { locale: "en-US", formats: "en-US" },
    };

    const reply = once(worker, "message").then(([message]) => message as WorkerReply);
    worker.postMessage(request);

    // Only lists that stopped coming wait for this.
    expect(await Promise.race([allArrived.promise, delay(10_000, "stopped coming")])).toBe(
      "all arrived",
    );
    hearBack();
    expect(await reply).toMatchObject({ id: 1, ok: true });
    expect(connections).toBe(1);
  } finally {
    await worker.terminate();

    for (const socket of sockets) socket.destroy();
    line.close();
    provider.close();
  }
}, 20_000);
