import { languageName, writeVtt } from "@subtitly/core";
import { probeMedia, readSubtitleFile } from "@subtitly/core/node";
import { CastError, CastSession, type SocketFactory, tlsSocketFactory } from "./cast.js";
import { MediaShare, type SharedMedia, contentTypeFor, lanAddressFor, tvCompatibility } from "./media.js";

export interface PlayOnTvRequest {
  tvIp: string;
  videoPath: string;
  subtitlePath: string;
  lang: string;
  title: string;
  fontScale: number;
}

export interface PlayOnTvResult {
  compatibility: "ok" | "maybe";
}

interface Active {
  session: CastSession;
  shared: SharedMedia;
}

/** Holds the media server and the live Cast connection per TV. Starting a new cast on a TV replaces the old one. */
export class TvController {
  private readonly media = new MediaShare();
  private readonly active = new Map<string, Active>();

  constructor(private readonly factory: SocketFactory = tlsSocketFactory) {}

  async play(req: PlayOnTvRequest): Promise<PlayOnTvResult> {
    await this.stop(req.tvIp);
    const lanIp = lanAddressFor(req.tvIp);
    if (!lanIp) throw new CastError("this computer has no network connection to the TV");
    const info = await probeMedia(req.videoPath);
    const vtt = writeVtt(await readSubtitleFile(req.subtitlePath));
    const shared = await this.media.share(req.videoPath, vtt, lanIp);
    const session = new CastSession(req.tvIp, this.factory);
    try {
      await session.open();
      await session.launch();
      await session.load({
        contentUrl: shared.videoUrl,
        contentType: contentTypeFor(req.videoPath),
        vttUrl: shared.vttUrl,
        lang: req.lang,
        langName: languageName(req.lang),
        title: req.title,
        fontScale: req.fontScale,
      });
    } catch (e) {
      session.close();
      shared.close();
      throw e;
    }
    session.once("closed", () => {
      if (this.active.get(req.tvIp)?.session === session) {
        this.active.delete(req.tvIp);
        shared.close();
      }
    });
    this.active.set(req.tvIp, { session, shared });
    return { compatibility: tvCompatibility({ formatName: info.formatName, videoCodec: info.streams.find((s) => s.type === "video")?.codec }) };
  }

  async stop(tvIp: string): Promise<boolean> {
    const a = this.active.get(tvIp);
    if (!a) return false;
    this.active.delete(tvIp);
    await a.session.stop().catch(() => undefined);
    a.shared.close();
    return true;
  }

  isPlaying(tvIp: string): boolean {
    return this.active.has(tvIp);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.active.keys()].map((ip) => this.stop(ip)));
    this.media.shutdown();
  }
}
