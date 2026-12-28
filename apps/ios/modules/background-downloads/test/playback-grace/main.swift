import CryptoKit
import Foundation

// Runs the real TransferOwner, its queue file and its background URLSession against run.py's
// provider, which gives one connection and frees it half a second late. Only the Keychain is
// replaced. A check names a moment surely before the close it is about, so a slow Mac never fails it.

setvbuf(stdout, nil, _IOLBF, 0)
let provider = CommandLine.arguments[1]
let owner = TransferOwner.shared
var failures = 0
var leases = 0

func check(_ passed: Bool, _ what: String) {
  print("\(passed ? "ok  " : "FAIL") \(what)")
  if !passed { failures += 1 }
}

func now() -> TimeInterval { ProcessInfo.processInfo.systemUptime }
func seconds(_ value: TimeInterval) -> String { String(format: "%.2f s", value) }
func sleep(_ value: TimeInterval) async { try? await Task.sleep(nanoseconds: UInt64(value * 1e9)) }

struct Hold {
  let lease: String
  let at: TimeInterval
  let graceEnds: TimeInterval?
}

func acquire(_ source: String, until: TimeInterval?) async -> Hold {
  leases += 1
  let lease = "p-\(leases)"
  return await withCheckedContinuation { done in
    owner.acquirePlayback(source: source, lease: lease, until: until) { result in
      guard case .success(let answer) = result else { fatalError("refused: \(result)") }
      done.resume(
        returning: Hold(lease: lease, at: now(), graceEnds: answer["graceEnds"] as? TimeInterval))
    }
  }
}

/** Gives the lease back; the close it stamps lies between the two moments. */
@discardableResult
func release(_ grant: Hold) async -> (from: TimeInterval, to: TimeInterval) {
  let from = now()
  return await withCheckedContinuation { done in
    owner.releasePlayback(grant.lease) { done.resume(returning: (from, now())) }
  }
}

func get(_ path: String) async -> (status: Int, body: Data) {
  var request = URLRequest(url: URL(string: provider + path)!)
  request.cachePolicy = .reloadIgnoringLocalCacheData
  guard let (body, response) = try? await URLSession.shared.data(for: request) else {
    return (0, Data())
  }
  return ((response as? HTTPURLResponse)?.statusCode ?? 0, body)
}

/** What the provider saw of `source`'s file: requests, refusals, and whether one is open. */
struct Seen: Decodable {
  let asked: Int
  let refused: Int
  let open: Bool
}

func seen(_ source: String) async -> Seen {
  try! JSONDecoder().decode(Seen.self, from: await get("/seen/\(source)").body)
}

func until(_ what: String, _ met: () async -> Bool) async {
  let end = now() + 30
  while !(await met()) {
    if now() > end { fatalError("Timed out waiting for \(what)") }
    await sleep(0.02)
  }
}

var receipts: [String: String] = [:]

/** Queues `source`'s file and answers its download's id. */
func download(_ source: String, _ file: String) async -> String {
  let state: [String: Any] = await withCheckedContinuation { done in
    owner.sourceState(source) { done.resume(returning: try! $0.get()) }
  }
  let expected = state["expected"] as! [String: String]
  let enabled: [String: Any] = await withCheckedContinuation { done in
    owner.enableSource(source, epoch: expected["queueEpoch"]!, expected: expected["expected"]!) { done.resume(returning: try! $0.get()) }
  }
  let id = "d-\(source)"
  try! FileManager.default.createDirectory(at: folder(id), withIntermediateDirectories: true)
  let reserved: [String: Any] = await withCheckedContinuation { done in
    owner.reserve(id: id, ext: "mp4", source: source, generation: enabled["generation"] as! String) {
      done.resume(returning: try! $0.get())
    }
  }
  let _: Void = await withCheckedContinuation { done in
    owner.authorize(
      reserved["authorization"] as! String, url: "\(provider)/file/\(source)/\(file)", headers: [:]
    ) { result in
      try! result.get()
      done.resume()
    }
  }
  return id
}

func folder(_ id: String) -> URL {
  FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("downloads/\(id)", isDirectory: true)
}

/** Whether the copy is the provider's file, byte for byte. */
func whole(_ id: String, _ file: String) async -> Bool {
  guard let media = Names.media(id, "mp4"), let copy = try? Data(contentsOf: media) else { return false }
  let digest = SHA256.hash(data: copy).map { String(format: "%02x", $0) }.joined()
  return digest == String(decoding: await get("/digest/\(file)").body, as: UTF8.self)
}

func complete(_ id: String) async { await until("\(id) to finish") { receipts[id] == "complete" } }

func run() async {
  owner.listen { name, body in
    guard name == "receipt", let id = body["id"] as? String,
      let outcome = body["outcome"] as? [String: Any]
    else { return }
    DispatchQueue.main.async { receipts[id] = outcome["kind"] as? String }
  }
  let launched = now()
  owner.connect(foreground: false)

  let first = await acquire("launch", until: 0)
  check(first.at - launched >= 0.95, "waits its second after launch: \(seconds(first.at - launched))")
  check(first.graceEnds == nil, "says no second is left after launch")
  await release(first)

  var stream = await acquire("streams", until: nil)
  var closed = await release(stream)
  stream = await acquire("streams", until: nil)
  check(
    stream.at - closed.from >= 1,
    "waits the whole second when not asked sooner: \(seconds(stream.at - closed.from))")
  check(stream.graceEnds == nil, "says none of it is left")
  closed = await release(stream)
  stream = await acquire("streams", until: 0)
  check(
    stream.at - closed.from < 0.9,
    "goes out at once when asked to: \(seconds(stream.at - closed.from))")
  let ends = stream.graceEnds ?? 0
  check(ends >= closed.from + 1 && ends <= closed.to + 1, "says when the second ends")
  await sleep(0.6)
  let refused = await release(stream)
  let again = await acquire("streams", until: ends)
  check(again.at >= ends, "the next try waits for the rest of that second")
  check(
    again.at - refused.from < 1,
    "and for none of its own: \(seconds(again.at - refused.from))")
  await release(again)

  var film = await download("running", "large")
  await until("the transfer") { await seen("running").open }
  await sleep(0.3)
  var before = now()
  var channel = await acquire("running", until: 0)
  var provided = await seen("running")
  check(!provided.open, "a running transfer's request ended before the stream")
  check(channel.at - before >= 1, "and had its whole second: \(seconds(channel.at - before))")
  check(await get("/stream/running").status == 200, "the provider takes the stream")
  await release(channel)
  await complete(film)
  provided = await seen("running")
  check(provided.refused == 0, "its transfer went on, never refused, in \(provided.asked) requests")
  check(await whole(film, "large"), "and its copy is whole")

  before = now()
  film = await download("finishing", "small")
  await complete(film)
  channel = await acquire("finishing", until: 0)
  check(channel.at - before >= 1, "a finished transfer keeps its second: \(seconds(channel.at - before))")
  await release(channel)

  film = await download("other", "large")
  await until("the other transfer") { await seen("other").open }
  stream = await acquire("beside", until: nil)
  closed = await release(stream)
  channel = await acquire("beside", until: 0)
  check(channel.at - closed.from < 0.9, "another subscription's transfer doesn't hold it")
  check(await seen("other").open, "nor stops for it")
  await release(channel)
  await complete(film)
  check(await whole(film, "large"), "and its copy is whole")

  stream = await acquire("queued", until: nil)
  film = await download("queued", "small")
  for _ in 0..<5 {
    closed = await release(stream)
    stream = await acquire("queued", until: 0)
    await sleep(0.1)
  }
  provided = await seen("queued")
  check(provided.asked == 0, "a queued transfer never goes out between streams")
  closed = await release(stream)
  await until("the queued transfer") { await seen("queued").asked > 0 }
  check(now() - closed.from >= 1, "it goes out a second after the last: \(seconds(now() - closed.from))")
  await complete(film)
  check(await whole(film, "small"), "and its copy is whole")
}

/** A request no binding owns: a background task left by a process that ended without its queue. */
func leaveStray() async {
  let identifier = TransferOwner.identifier
  let session = URLSession(configuration: .background(withIdentifier: identifier))
  session.downloadTask(with: URL(string: "\(provider)/file/stray/slow")!).resume()
  await until("the stray request") { await seen("stray").open }
}

func afterStray() async {
  _ = owner
  await sleep(1.5)
  check(await seen("stray").open, "a request nothing accounts for goes on at launch")
  let before = now()
  owner.connect(foreground: false)
  let stream = await acquire("stray", until: 0)
  let provided = await seen("stray")
  check(!provided.open, "it ended before the stream")
  check(stream.at - before >= 1, "and had its whole second: \(seconds(stream.at - before))")
  await release(stream)
}

Task { @MainActor in
  switch CommandLine.arguments[2] {
  case "stray": await leaveStray()
  case "after-stray": await afterStray()
  default: await run()
  }
  exit(failures == 0 ? 0 : 1)
}
RunLoop.main.run()
