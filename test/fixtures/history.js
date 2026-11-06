// Shape of a music.youtube.com FEmusic_history browse response (trimmed to the
// fields the parser reads), modelled on ytmusicapi's parser.
const flex = (runs) => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs } } });
const watch = (videoId, type) => ({
  watchEndpoint: { videoId, watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { musicVideoType: type } } },
});
const browse = (id, pageType) => ({
  browseEndpoint: { browseId: id, browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType } } },
});
const sep = (text) => ({ text });

export function item({ videoId, title, artists = [], album, duration, type = "MUSIC_VIDEO_TYPE_ATV", channel, plainArtist }) {
  const artistRuns = [];
  artists.forEach((a, i) => {
    if (i) artistRuns.push(sep(" & "));
    artistRuns.push({ text: a, navigationEndpoint: browse(`UC${i}`, "MUSIC_PAGE_TYPE_ARTIST") });
  });
  const flexColumns = [flex([{ text: title, navigationEndpoint: watch(videoId, type) }])];
  if (artistRuns.length) flexColumns.push(flex(artistRuns));
  if (channel) flexColumns.push(flex([{ text: channel, navigationEndpoint: browse("UCch", "MUSIC_PAGE_TYPE_USER_CHANNEL") }, sep(" • "), sep("1.2M views")]));
  if (plainArtist) flexColumns.push(flex([{ text: plainArtist }]));
  if (album) flexColumns.push(flex([{ text: album, navigationEndpoint: browse("MPRE1", "MUSIC_PAGE_TYPE_ALBUM") }]));
  return {
    musicResponsiveListItemRenderer: {
      overlay: { musicItemThumbnailOverlayRenderer: { content: { musicPlayButtonRenderer: { playNavigationEndpoint: watch(videoId, type) } } } },
      flexColumns,
      fixedColumns: duration ? [{ musicResponsiveListItemFixedColumnRenderer: { text: { runs: [{ text: duration }] } } }] : undefined,
    },
  };
}

export const shelf = (title, items) => ({ musicShelfRenderer: { title: { runs: [{ text: title }] }, contents: items } });

export const response = (sections) => ({
  contents: { singleColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: sections } } } }] } },
});
