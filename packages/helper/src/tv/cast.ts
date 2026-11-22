/** Cast sender for the Default Media Receiver: launch, load a video with a WebVTT text track, stop. */
import { connect as tlsConnect } from "node:tls";
import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import { CastFramer, type CastMessage, encodeCastMessage } from "./protocol.js";

export const DEFAULT_MEDIA_RECEIVER = "CC1AD845";
const NS_CONNECTION = "urn:x-cast:com.google.cast.tp.connection";
const NS_HEARTBEAT = "urn:x-cast:com.google.cast.tp.heartbeat";
const NS_RECEIVER = "urn:x-cast:com.google.cast.receiver";
const NS_MEDIA = "urn:x-cast:com.google.cast.media";
const SENDER = "sender-0";
const RECEIVER = "receiver-0";

export interface LoadSpec {
  contentUrl: string;
  contentType: string;
  vttUrl: string;
  /** ISO 639-1 of the subtitles. */
  lang: string;
  /** Human name shown in the TV's track menu. */
  langName: string;
  title: string;
  /** textTrackStyle.fontScale. 2.0 reads comfortably on a living-room TV (about FontSize 26 at 1080p). */
  fontScale: number;
}

/** textTrackStyle for the receiver: white text with a black outline, no box, scaled. */
export function textTrackStyle(fontScale: number): Record<string, unknown> {
  return {
    backgroundColor: "#00000000",
    foregroundColor: "#FFFFFFFF",
    edgeType: "OUTLINE",
    edgeColor: "#000000FF",
    fontScale,
    fontStyle: "NORMAL",
    fontFamily: "Droid Sans",
    fontGenericFamily: "SANS_SERIF",
    windowType: "NONE",
  };
}

/** The LOAD request: video + one WebVTT text track, switched on from the start. Pure, so it can be unit-tested without a TV. */
export function buildLoadPayload(spec: LoadSpec, requestId: number, sessionId: string): Record<string, unknown> {
  return {
    type: "LOAD",
    requestId,
    sessionId,
    autoplay: true,
    currentTime: 0,
    activeTrackIds: [1],
    media: {
      contentId: spec.contentUrl,
      contentType: spec.contentType,
      streamType: "BUFFERED",
      metadata: { metadataType: 0, title: spec.title },
      tracks: [
        {
          trackId: 1,
          type: "TEXT",
          trackType: "TEXT",
          trackContentId: spec.vttUrl,
          trackContentType: "text/vtt",
          subtype: "SUBTITLES",
          language: spec.lang,
          name: spec.langName,
        },
      ],
      textTrackStyle: textTrackStyle(spec.fontScale),
    },
  };
}

export class CastError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CastError";
  }
}

export type SocketFactory = (host: string, port: number) => Promise<Duplex>;

/**
 * Cast devices present a self-signed certificate on port 8009, so it cannot be verified against a CA (every Cast
 * sender library works this way). The risk is limited to a device the user typed in by IP on their own network,
 * and nothing secret travels over the socket: only the URLs of a video the helper is serving on the LAN.
 */
export const tlsSocketFactory: SocketFactory = (host, port) =>
  new Promise((resolve, reject) => {
    const socket = tlsConnect({ host, port, rejectUnauthorized: false }, () => resolve(socket));
    socket.once("error", reject);
    socket.setTimeout(10_000, () => socket.destroy(new Error("timed out connecting to the TV")));
  });

interface Pending {
  resolve: (m: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** One connection to one Cast device. */
export class CastSession extends EventEmitter {
  private socket: Duplex | undefined;
  private readonly framer = new CastFramer();
  private requestId = 0;
  private readonly pending = new Map<number, Pending>();
  private heartbeat: NodeJS.Timeout | undefined;
  private closed = false;
  sessionId = "";
  transportId = "";

  constructor(
    private readonly host: string,
    private readonly factory: SocketFactory = tlsSocketFactory,
    private readonly port = 8009,
  ) {
    super();
  }

  async open(): Promise<void> {
    const socket = await this.factory(this.host, this.port);
    this.socket = socket;
    (socket as Partial<import("node:net").Socket>).setTimeout?.(0);
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const m of this.framer.push(chunk)) this.onMessage(m);
      } catch (e) {
        this.fail(e as Error);
      }
    });
    socket.on("error", (e) => this.fail(e));
    socket.on("close", () => this.fail(new CastError("the TV closed the connection")));
    this.send(NS_CONNECTION, { type: "CONNECT" }, RECEIVER);
    this.heartbeat = setInterval(() => this.send(NS_HEARTBEAT, { type: "PING" }, RECEIVER), 5000);
    this.heartbeat.unref();
  }

  private send(namespace: string, payload: Record<string, unknown>, destinationId: string): void {
    if (!this.socket || this.closed) return;
    this.socket.write(encodeCastMessage({ sourceId: SENDER, destinationId, namespace, payloadUtf8: JSON.stringify(payload) }));
  }

  private onMessage(m: CastMessage): void {
    if (!m.payloadUtf8) return;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(m.payloadUtf8) as Record<string, unknown>;
    } catch {
      return;
    }
    if (m.namespace === NS_HEARTBEAT) {
      if (data.type === "PING") this.send(NS_HEARTBEAT, { type: "PONG" }, m.sourceId);
      return;
    }
    if (m.namespace === NS_CONNECTION && data.type === "CLOSE") {
      this.fail(new CastError("the TV ended the session"));
      return;
    }
    const id = typeof data.requestId === "number" ? data.requestId : 0;
    const waiter = this.pending.get(id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      if (data.type === "LOAD_FAILED" || data.type === "INVALID_REQUEST" || data.type === "LAUNCH_ERROR" || data.type === "INVALID_PLAYER_STATE") {
        waiter.reject(new CastError(`the TV refused the request (${String(data.type)}${data.reason ? `: ${String(data.reason)}` : ""})`));
      } else {
        waiter.resolve(data);
      }
    }
    this.emit("message", m.namespace, data);
  }

  private request(namespace: string, payload: Record<string, unknown>, destinationId: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const requestId = ++this.requestId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new CastError(`the TV did not answer (${String(payload.type)})`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.send(namespace, { ...payload, requestId }, destinationId);
    });
  }

  /** Start the Default Media Receiver (or find it already running). */
  async launch(appId = DEFAULT_MEDIA_RECEIVER): Promise<void> {
    const status = await this.request(NS_RECEIVER, { type: "LAUNCH", appId }, RECEIVER, 15_000);
    const apps = ((status.status as { applications?: { appId?: string; transportId?: string; sessionId?: string }[] } | undefined)?.applications ?? []).filter((a) => a.appId === appId);
    const app = apps[0];
    if (!app?.transportId || !app.sessionId) throw new CastError("the TV did not start its media player");
    this.transportId = app.transportId;
    this.sessionId = app.sessionId;
    this.send(NS_CONNECTION, { type: "CONNECT" }, this.transportId);
  }

  /** Load the video with its subtitle track. Resolves with the first MEDIA_STATUS. */
  async load(spec: LoadSpec): Promise<Record<string, unknown>> {
    const requestId = this.requestId + 1;
    return this.request(NS_MEDIA, buildLoadPayload(spec, requestId, this.sessionId), this.transportId, 25_000);
  }

  async stop(): Promise<void> {
    if (this.sessionId) this.send(NS_RECEIVER, { type: "STOP", sessionId: this.sessionId, requestId: ++this.requestId }, RECEIVER);
    await new Promise((r) => setTimeout(r, 150));
    this.close();
  }

  close(): void {
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.socket?.destroy();
    this.emit("closed");
  }

  private fail(e: Error): void {
    if (this.closed) return;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    this.pending.clear();
    this.close();
  }
}
