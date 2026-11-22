import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type Socket, connect as netConnect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CastSession, DEFAULT_MEDIA_RECEIVER, buildLoadPayload, textTrackStyle } from "../src/tv/cast.js";
import { MediaShare, contentTypeFor, lanAddressFor, parseRange, tvCompatibility } from "../src/tv/media.js";
import { CastFramer, decodeCastMessage, encodeCastMessage } from "../src/tv/protocol.js";

describe("cast protocol framing", () => {
  const msg = { sourceId: "sender-0", destinationId: "receiver-0", namespace: "urn:x-cast:com.google.cast.tp.connection", payloadUtf8: '{"type":"CONNECT"}' };

  it("round-trips a message (including Cyrillic text in the payload)", () => {
    const m = { ...msg, payloadUtf8: JSON.stringify({ title: "Субтитри" }) };
    const frame = encodeCastMessage(m);
    expect(frame.readUInt32BE(0)).toBe(frame.length - 4);
    expect(decodeCastMessage(frame.subarray(4))).toEqual(m);
  });

  it("matches the protobuf wire format byte for byte for a known message", () => {
    const frame = encodeCastMessage({ sourceId: "a", destinationId: "b", namespace: "n", payloadUtf8: "{}" });
    // 08 00 | 12 01 'a' | 1a 01 'b' | 22 01 'n' | 28 00 | 32 02 '{}'
    expect([...frame.subarray(4)]).toEqual([0x08, 0, 0x12, 1, 0x61, 0x1a, 1, 0x62, 0x22, 1, 0x6e, 0x28, 0, 0x32, 2, 0x7b, 0x7d]);
  });

  it("reassembles frames split at any byte and several frames in one chunk", () => {
    const a = encodeCastMessage(msg);
    const b = encodeCastMessage({ ...msg, payloadUtf8: '{"type":"PING"}' });
    const all = Buffer.concat([a, b]);
    for (let cut = 1; cut < all.length; cut += 7) {
      const f = new CastFramer();
      const got = [...f.push(all.subarray(0, cut)), ...f.push(all.subarray(cut))];
      expect(got.map((m) => m.payloadUtf8)).toEqual(['{"type":"CONNECT"}', '{"type":"PING"}']);
    }
  });

  it("handles payloads longer than 127 bytes (multi-byte varint lengths)", () => {
    const big = JSON.stringify({ x: "y".repeat(5000) });
    const f = new CastFramer();
    expect(f.push(encodeCastMessage({ ...msg, payloadUtf8: big }))[0]?.payloadUtf8).toBe(big);
  });
});

describe("LOAD payload", () => {
  const spec = {
    contentUrl: "http://192.168.1.12:5000/v/abc/video.mp4",
    contentType: "video/mp4",
    vttUrl: "http://192.168.1.12:5000/v/abc/subs.vtt",
    lang: "bg",
    langName: "Bulgarian",
    title: "Fawlty Towers",
    fontScale: 2.0,
  };

  it("carries the video, one WebVTT track switched on from the start, and the approved font scale", () => {
    const p = buildLoadPayload(spec, 7, "session-1") as any;
    expect(p).toMatchObject({ type: "LOAD", requestId: 7, sessionId: "session-1", autoplay: true, currentTime: 0, activeTrackIds: [1] });
    expect(p.media).toMatchObject({ contentId: spec.contentUrl, contentType: "video/mp4", streamType: "BUFFERED" });
    expect(p.media.tracks).toEqual([
      { trackId: 1, type: "TEXT", trackType: "TEXT", trackContentId: spec.vttUrl, trackContentType: "text/vtt", subtype: "SUBTITLES", language: "bg", name: "Bulgarian" },
    ]);
    expect(p.media.textTrackStyle.fontScale).toBe(2);
    expect(p.media.textTrackStyle).toMatchObject({ edgeType: "OUTLINE", foregroundColor: "#FFFFFFFF", backgroundColor: "#00000000" });
  });

  it("uses the Default Media Receiver app id", () => {
    expect(DEFAULT_MEDIA_RECEIVER).toBe("CC1AD845");
    expect(textTrackStyle(1.5).fontScale).toBe(1.5);
  });
});

describe("CastSession against a fake receiver", () => {
  let server: ReturnType<typeof createServer>;
  let port: number;
  const received: { ns: string; data: any; dest: string }[] = [];
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    server = createServer((sock) => {
      sockets.add(sock);
      const framer = new CastFramer();
      const reply = (ns: string, dest: string, payload: object): void => void sock.write(encodeCastMessage({ sourceId: "receiver-0", destinationId: dest, namespace: ns, payloadUtf8: JSON.stringify(payload) }));
      sock.on("data", (d) => {
        for (const m of framer.push(d)) {
          const data = JSON.parse(m.payloadUtf8 ?? "{}");
          received.push({ ns: m.namespace, data, dest: m.destinationId });
          if (data.type === "LAUNCH") {
            reply("urn:x-cast:com.google.cast.receiver", "sender-0", { type: "RECEIVER_STATUS", requestId: data.requestId, status: { applications: [{ appId: data.appId, transportId: "web-9", sessionId: "sess-9" }] } });
          } else if (data.type === "LOAD") {
            reply("urn:x-cast:com.google.cast.media", "sender-0", { type: "MEDIA_STATUS", requestId: data.requestId, status: [{ playerState: "BUFFERING" }] });
          } else if (data.type === "PING") {
            reply("urn:x-cast:com.google.cast.tp.heartbeat", "sender-0", { type: "PONG" });
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });

  it("connects, launches the media player, loads video + subtitles, and stops", async () => {
    const session = new CastSession("127.0.0.1", async (_h, p) => netConnect(p, "127.0.0.1"), port);
    await session.open();
    await session.launch();
    expect(session.transportId).toBe("web-9");
    const status = await session.load({ contentUrl: "http://x/v.mp4", contentType: "video/mp4", vttUrl: "http://x/s.vtt", lang: "bg", langName: "Bulgarian", title: "T", fontScale: 2 });
    expect((status.status as any)[0].playerState).toBe("BUFFERING");
    await session.stop();

    const types = received.map((r) => `${r.ns.split(".").pop()}:${r.data.type}->${r.dest}`);
    expect(types[0]).toBe("connection:CONNECT->receiver-0");
    expect(types).toContain("receiver:LAUNCH->receiver-0");
    expect(types).toContain("connection:CONNECT->web-9");
    expect(types).toContain("media:LOAD->web-9");
    expect(types).toContain("receiver:STOP->receiver-0");
    const load = received.find((r) => r.data.type === "LOAD")!;
    expect(load.data.sessionId).toBe("sess-9");
    expect(load.data.media.tracks[0].trackContentType).toBe("text/vtt");
    const launch = received.find((r) => r.data.type === "LAUNCH")!;
    expect(launch.data.appId).toBe("CC1AD845");
  });

  it("fails clearly when the TV refuses the media", async () => {
    server.removeAllListeners("connection");
    server.on("connection", (sock) => {
      const framer = new CastFramer();
      sock.on("data", (d) => {
        for (const m of framer.push(d)) {
          const data = JSON.parse(m.payloadUtf8 ?? "{}");
          const send = (ns: string, payload: object): void => void sock.write(encodeCastMessage({ sourceId: "receiver-0", destinationId: "sender-0", namespace: ns, payloadUtf8: JSON.stringify(payload) }));
          if (data.type === "LAUNCH") send("urn:x-cast:com.google.cast.receiver", { type: "RECEIVER_STATUS", requestId: data.requestId, status: { applications: [{ appId: data.appId, transportId: "t", sessionId: "s" }] } });
          if (data.type === "LOAD") send("urn:x-cast:com.google.cast.media", { type: "LOAD_FAILED", requestId: data.requestId, reason: "INVALID_REQUEST" });
        }
      });
    });
    const session = new CastSession("127.0.0.1", async (_h, p) => netConnect(p, "127.0.0.1"), port);
    await session.open();
    await session.launch();
    await expect(session.load({ contentUrl: "http://x/v.mkv", contentType: "video/x-matroska", vttUrl: "http://x/s.vtt", lang: "bg", langName: "Bulgarian", title: "T", fontScale: 2 })).rejects.toThrow(/LOAD_FAILED/);
    session.close();
  });
});

describe("media share", () => {
  let dir: string;
  const body = Buffer.from("0123456789".repeat(100));
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "subtitly-tv-"));
    await writeFile(join(dir, "clip.mp4"), body);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("serves the video with Range support and the subtitles as WebVTT, both with CORS", async () => {
    const share = new MediaShare();
    const media = await share.share(join(dir, "clip.mp4"), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nЗдравей\n", "127.0.0.1");
    try {
      const full = await fetch(media.videoUrl);
      expect(full.status).toBe(200);
      expect(full.headers.get("accept-ranges")).toBe("bytes");
      expect(full.headers.get("access-control-allow-origin")).toBe("*");
      expect(Buffer.from(await full.arrayBuffer()).equals(body)).toBe(true);

      const part = await fetch(media.videoUrl, { headers: { Range: "bytes=10-19" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe(`bytes 10-19/${body.length}`);
      expect(Buffer.from(await part.arrayBuffer()).toString()).toBe("0123456789");

      const tail = await fetch(media.videoUrl, { headers: { Range: "bytes=-5" } });
      expect(tail.status).toBe(206);
      expect(Buffer.from(await tail.arrayBuffer()).toString()).toBe("56789");

      expect((await fetch(media.videoUrl, { headers: { Range: `bytes=${body.length + 5}-` } })).status).toBe(416);

      const vtt = await fetch(media.vttUrl);
      expect(vtt.headers.get("content-type")).toContain("text/vtt");
      expect(vtt.headers.get("access-control-allow-origin")).toBe("*");
      expect(await vtt.text()).toContain("Здравей");

      const pre = await fetch(media.vttUrl, { method: "OPTIONS" });
      expect(pre.status).toBe(204);
      expect((await fetch(media.videoUrl.replace(/[0-9a-f]{32}/, "0".repeat(32)))).status).toBe(404);
    } finally {
      media.close();
    }
    await expect(fetch(media.videoUrl)).rejects.toThrow();
  });
});

describe("tv helpers", () => {
  it("parseRange", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=90-200", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("invalid");
    expect(parseRange("bytes=5-2", 100)).toBe("invalid");
    expect(parseRange("items=1-2", 100)).toBeNull();
  });

  it("lanAddressFor picks the interface on the TV's subnet", () => {
    const ifaces = {
      Ethernet: [{ address: "10.0.0.5", netmask: "255.255.255.0", family: "IPv4", internal: false, mac: "", cidr: null }],
      "Wi-Fi": [{ address: "192.168.1.12", netmask: "255.255.255.0", family: "IPv4", internal: false, mac: "", cidr: null }],
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", internal: true, mac: "", cidr: null }],
    } as any;
    expect(lanAddressFor("192.168.1.10", ifaces)).toBe("192.168.1.12");
    expect(lanAddressFor("172.16.0.9", ifaces)).toBe("10.0.0.5");
  });

  it("contentTypeFor and tvCompatibility", () => {
    expect(contentTypeFor("a.MKV")).toBe("video/x-matroska");
    expect(contentTypeFor("a.mp4")).toBe("video/mp4");
    expect(tvCompatibility({ formatName: "mov,mp4,m4a,3gp,3g2,mj2", videoCodec: "h264" })).toBe("ok");
    expect(tvCompatibility({ formatName: "matroska,webm", videoCodec: "av1" })).toBe("maybe");
    expect(tvCompatibility({ formatName: "avi", videoCodec: "mpeg4" })).toBe("maybe");
  });
});
