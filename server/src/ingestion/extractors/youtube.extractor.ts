import { Innertube } from "youtubei.js";
import { sha256 } from "hash-wasm";
import { parseYoutubeUrl } from "@/lib/youtube";
import { fetchYoutubeCaptions, fetchYoutubeInfo, hasYtDlp } from "@/lib/ytdlp";
import { fetchTranscriptViaLangchain } from "@/lib/youtube-langchain";
import { childLogger } from "@/lib/logger";
import {
  ExtractionError,
  type Extractor,
  type ExtractorInput,
  type ExtractionResult,
} from "./types";
import type { Block, SiblingSource } from "./types";
import type { CaptionTrack } from "@/types/domain";

/**
 * Captions only. Whisper style transcription of a video with no caption track is
 * explicitly out of scope, so that case fails with a message saying so rather
 * than silently producing nothing.
 */
export type Cue = { text: string; startSec: number; endSec: number };

export type VideoTranscript = {
  title: string;
  author?: string;
  durationSec?: number;
  /** Timed cues when the route provides them. */
  cues: Cue[];
  /**
   * Plain transcript text, when the route returns no timings. The extractor
   * emits character range locators for these instead of timestamps, so a
   * citation still opens the right passage without claiming a second it cannot
   * actually seek to.
   */
  text?: string;
  /** Every track the video advertises, for the viewer's language switch. */
  tracks?: CaptionTrack[];
  /** The track these cues came from. */
  language?: string;
};

export type YoutubeClient = {
  fetchTranscript: (videoId: string) => Promise<VideoTranscript>;
  fetchPlaylist: (playlistId: string) => Promise<{ title: string; videoIds: string[] }>;
};

const log = childLogger("youtube");

let innertube: Promise<Innertube> | null = null;

function client(): Promise<Innertube> {
  // The player must be retrieved. Skipping it is faster and returns an info
  // object whose caption_tracks array is simply empty, which made every video
  // look like it had no captions at all: this one reports three tracks with the
  // player and zero without. The diagnosis below depends on knowing the
  // difference between a video with no captions and one whose captions YouTube
  // will not hand over.
  innertube ??= Innertube.create();
  return innertube;
}

export const liveYoutubeClient: YoutubeClient = {
  async fetchTranscript(videoId: string): Promise<VideoTranscript> {
    const youtube = await client();

    const url = `https://www.youtube.com/watch?v=${videoId}`;

    let info;
    try {
      info = await youtube.getInfo(videoId);
    } catch (error) {
      log.warn({ err: error, videoId }, "youtubei.js could not load the video");
      return fetchViaYtDlpOnly(videoId, url, undefined);
    }

    // A video YouTube refuses to play for youtubei.js comes back with no title
    // and no caption tracks, which the checks below would read as "no
    // captions". The usual cause is YouTube's bot check ("Sign in to confirm
    // you're not a bot"), which catches youtubei.js well before it catches a
    // current yt-dlp. So hand over to yt-dlp rather than giving up: the video
    // is very likely fine, and the captions are still reachable.
    const playability = info.playability_status;
    if (playability && playability.status !== "OK") {
      log.warn(
        { videoId, status: playability.status, reason: playability.reason },
        "youtubei.js was refused, trying yt-dlp",
      );
      return fetchViaYtDlpOnly(videoId, url, {
        status: String(playability.status),
        reason: String(playability.reason ?? ""),
      });
    }

    // Whether the video HAS captions and whether YouTube will SERVE them are
    // two different questions, and conflating them produced a message that was
    // simply false: a video with a caption track was reported as having
    // captions disabled, which sent people looking for a setting to change on
    // a video they may not even own.
    // Read before the checks below, not after, so every failure from here on can
    // carry it: a row that fails still gets to be called what it is.
    const title = info.basic_info.title ?? `YouTube video ${videoId}`;
    const extras = {
      ...(info.basic_info.author ? { author: info.basic_info.author } : {}),
      ...(info.basic_info.duration ? { durationSec: info.basic_info.duration } : {}),
    };

    const tracks = info.captions?.caption_tracks ?? [];

    if (tracks.length === 0) {
      throw new ExtractionError(
        "This video has no captions. Upload a VTT or SRT transcript for it instead.",
        { title },
      );
    }

    const available: CaptionTrack[] = tracks
      .map((track) => ({
        code: String(track.language_code ?? ""),
        label: String(track.name?.text ?? track.language_code ?? "").trim(),
      }))
      .filter((track) => track.code.length > 0);

    const languages = available.map((track) => track.code);

    // yt-dlp first, because it is the only route that returns timings, and
    // timings are what make the video watchable next to the transcript: they
    // are what lets a line seek the player and the player highlight a line.
    // Ordering LangChain ahead of it cost exactly that, since the loader
    // returns one undifferentiated block of text and every video that reached
    // it lost its timeline.
    if (await hasYtDlp()) {
      try {
        const timed = await fetchYoutubeCaptions(url, languages);
        if (timed) {
          return {
            title,
            ...extras,
            cues: timed.cues,
            language: timed.language,
            tracks: available,
          };
        }
        log.warn({ videoId }, "yt-dlp returned no cues, falling back");
      } catch (error) {
        log.warn({ err: error, videoId }, "yt-dlp failed, falling back");
      }
    }

    // LangChain's loader next. It always produces something readable, so a
    // video still indexes when yt-dlp is missing; it just cannot be followed
    // along with the player.
    const viaLangchain = await fetchTranscriptViaLangchain(url, languages);
    if (viaLangchain) {
      return {
        title: viaLangchain.title ?? title,
        ...extras,
        ...(viaLangchain.author ? { author: viaLangchain.author } : {}),
        cues: [],
        text: viaLangchain.text,
        tracks: available,
      };
    }

    let transcript;
    try {
      transcript = await info.getTranscript();
    } catch {
      // The track exists and YouTube still refuses to hand it over. This is
      // their side, not a setting on the video, so the message says so and
      // points at the route that does work.
      const languages = tracks
        .map((track) => String(track.name?.text ?? track.language_code ?? "").trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(", ");

      const installed = await hasYtDlp();

      throw new ExtractionError(
        `YouTube would not release the captions for this video${
          languages ? ` (it has: ${languages})` : ""
        }. This is a restriction on their side, not a setting on the video. ` +
          (installed
            ? "Fetching them another way also failed, which usually means YouTube is rate limiting this machine. Wait a few minutes and press Retry, or add the transcript as a VTT or SRT source."
            : "Installing yt-dlp on the server lets this work automatically. Until then, download the transcript yourself and add it here as a VTT or SRT source."),
        { title },
      );
    }

    const segments = transcript.transcript.content?.body?.initial_segments ?? [];

    const cues: Cue[] = segments
      .map((segment) => ({
        text: String(segment.snippet.text ?? "").trim(),
        startSec: Number(segment.start_ms) / 1000,
        endSec: Number(segment.end_ms) / 1000,
      }))
      .filter((cue) => cue.text.length > 0);

    if (cues.length === 0) {
      throw new ExtractionError(
        "This video has no caption track. Upload a VTT or SRT transcript for it instead.",
        { title },
      );
    }

    return { title, ...extras, cues };
  },

  async fetchPlaylist(playlistId: string): Promise<{ title: string; videoIds: string[] }> {
    const youtube = await client();

    try {
      const playlist = await youtube.getPlaylist(playlistId);
      const videoIds = playlist.videos
        .map((video) => ("id" in video ? String(video.id) : ""))
        .filter(Boolean);

      return { title: playlist.info.title ?? `Playlist ${playlistId}`, videoIds };
    } catch {
      throw new ExtractionError("That playlist could not be loaded. It may be private.");
    }
  },
};

type Refusal = { status: string; reason: string };

/**
 * The route for a video youtubei.js could not read: yt-dlp for the metadata
 * and the captions both.
 *
 * When yt-dlp cannot read it either, the failure is reported as what it is,
 * from what YouTube said to youtubei.js. Only when yt-dlp reads the video and
 * finds no track is it called a video without captions.
 */
async function fetchViaYtDlpOnly(
  videoId: string,
  url: string,
  refusal: Refusal | undefined,
): Promise<VideoTranscript> {
  const fallbackTitle = `YouTube video ${videoId}`;

  if (!(await hasYtDlp())) {
    throw refusalError(refusal, fallbackTitle);
  }

  let meta;
  try {
    meta = await fetchYoutubeInfo(url);
  } catch (error) {
    log.warn({ err: error, videoId }, "yt-dlp could not read the video either");
    throw refusalError(refusal, fallbackTitle);
  }

  const title = meta.title ?? fallbackTitle;

  if (meta.tracks.length === 0) {
    throw new ExtractionError(
      "This video has no captions. Upload a VTT or SRT transcript for it instead.",
      { title },
    );
  }

  const timed = await fetchYoutubeCaptions(
    url,
    meta.tracks.map((track) => track.code),
  );

  if (!timed) {
    throw new ExtractionError(
      "YouTube would not release the captions for this video right now. The video itself is fine: wait a few minutes and try again, or add its transcript as a VTT or SRT source.",
      { title },
    );
  }

  return {
    title,
    ...(meta.author ? { author: meta.author } : {}),
    ...(meta.durationSec !== undefined ? { durationSec: meta.durationSec } : {}),
    cues: timed.cues,
    language: timed.language,
    tracks: meta.tracks,
  };
}

function refusalError(refusal: Refusal | undefined, title: string): ExtractionError {
  if (!refusal) {
    return new ExtractionError("That video could not be loaded. It may be private or removed.", {
      title,
    });
  }

  if (refusal.status === "LOGIN_REQUIRED" && /bot/i.test(refusal.reason)) {
    return new ExtractionError(
      "YouTube is temporarily blocking our server from reading this video (it asked us to prove we are not a bot). " +
        "The video itself is fine. Try again later, or add its transcript as a VTT or SRT source.",
      { title },
    );
  }

  return new ExtractionError(
    `YouTube would not open this video${refusal.reason ? `: ${refusal.reason}` : ""}. It may be private, age restricted or unavailable in this region.`,
    { title },
  );
}

export function createYoutubeExtractor(api: YoutubeClient = liveYoutubeClient): Extractor {
  return {
    type: "YOUTUBE",

    async extract(input: ExtractorInput): Promise<ExtractionResult> {
      if (!input.originalUrl) {
        throw new ExtractionError("This YouTube source has no URL.");
      }

      const target = parseYoutubeUrl(input.originalUrl);

      // FR-2.5. A playlist row produces no blocks of its own: it expands into one
      // sibling source per video, and each of those is ingested normally.
      if (target.kind === "playlist") {
        const playlist = await api.fetchPlaylist(target.playlistId);

        if (playlist.videoIds.length === 0) {
          throw new ExtractionError("That playlist has no videos.");
        }

        const siblings: SiblingSource[] = [];
        for (const videoId of playlist.videoIds) {
          const url = `https://www.youtube.com/watch?v=${videoId}`;
          siblings.push({
            type: "YOUTUBE",
            title: `YouTube video ${videoId}`,
            originalUrl: url,
            contentHash: await sha256(url),
          });
        }

        return { title: playlist.title, blocks: [], metadata: {}, siblings };
      }

      const video = await api.fetchTranscript(target.videoId);
      await input.onProgress?.("Reading captions", 60);

      // A route that returned timings gives timed blocks. A route that returned
      // only text gives character ranges instead: the passage a citation opens
      // is still exact, it just cannot seek the player to a second, and
      // inventing a plausible timestamp would be worse than not having one.
      const blocks: Block[] = video.cues.length
        ? video.cues.map((cue) => ({
            text: cue.text,
            locator: { kind: "timed", startSec: cue.startSec, endSec: cue.endSec },
          }))
        : paragraphBlocks(video.text ?? "");

      if (blocks.length === 0) {
        throw new ExtractionError("That video's transcript came back empty.");
      }

      return {
        title: video.title,
        blocks,
        metadata: {
          videoId: target.videoId,
          cueCount: video.cues.length,
          ...(video.tracks && video.tracks.length > 0 ? { captionTracks: video.tracks } : {}),
          ...(video.language ? { captionLanguage: video.language } : {}),
          ...(video.author ? { author: video.author } : {}),
          ...(video.durationSec !== undefined
            ? { durationSec: video.durationSec }
            : { durationSec: Math.round(video.cues[video.cues.length - 1]?.endSec ?? 0) }),
        },
      };
    },
  };
}

export const youtubeExtractor = createYoutubeExtractor();

/**
 * Splits a plain transcript into blocks that carry their own character range.
 *
 * Paragraph first, and only falling back to sentences when the transcript
 * arrives as one unbroken run, which auto generated captions usually do. The
 * offsets are measured against the original string so a locator points at the
 * real position in the stored text rather than at a reconstruction of it.
 */
function paragraphBlocks(text: string): Block[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];

  const pattern = /[^\n]+(?:\n(?!\n)[^\n]+)*/g;
  const parts = trimmed.match(pattern) ?? [];
  const pieces = parts.length > 1 ? parts : (trimmed.match(/[^.!?]+[.!?]*\s*/g) ?? [trimmed]);

  const blocks: Block[] = [];
  let cursor = 0;

  for (const piece of pieces) {
    const startChar = trimmed.indexOf(piece, cursor);
    if (startChar === -1) continue;

    cursor = startChar + piece.length;
    const body = piece.trim();
    if (body.length === 0) continue;

    blocks.push({
      text: body,
      locator: { kind: "text", startChar, endChar: startChar + piece.length },
    });
  }

  return blocks;
}
