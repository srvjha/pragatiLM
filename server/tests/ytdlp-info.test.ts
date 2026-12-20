import { describe, expect, it } from "vitest";
import { parseYoutubeInfo } from "@/lib/ytdlp";

describe("parseYoutubeInfo", () => {
  it("keeps hand written tracks and only the original auto track", () => {
    // Shaped like real `yt-dlp -J` output: one manual track, live chat, and an
    // automatic list that is mostly machine translations. Offering those would
    // ask YouTube to auto translate, which it answers with 429.
    const info = parseYoutubeInfo({
      title: "A talk",
      uploader: "Someone",
      duration: 1886.4,
      subtitles: { hi: [{ name: "Hindi" }], live_chat: [{ name: "" }] },
      automatic_captions: {
        "en-orig": [{ name: "English (Original)" }],
        en: [{ name: "English" }],
        fr: [{ name: "French" }],
        ab: [{ name: "Abkhazian" }],
      },
    });

    expect(info).toEqual({
      title: "A talk",
      author: "Someone",
      durationSec: 1886,
      tracks: [
        { code: "hi", label: "Hindi" },
        { code: "en", label: "English" },
      ],
    });
  });

  it("does not list a language twice when it is both manual and auto", () => {
    const info = parseYoutubeInfo({
      subtitles: { en: [{ name: "English" }] },
      automatic_captions: { "en-orig": [{ name: "English (Original)" }] },
    });

    expect(info.tracks).toEqual([{ code: "en", label: "English" }]);
  });

  it("reports no tracks for a video without captions", () => {
    expect(parseYoutubeInfo({ title: "Silent" }).tracks).toEqual([]);
  });
});
