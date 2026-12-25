import * as dotenv from 'dotenv';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  Interaction,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ThreadChannel,
} from 'discord.js';
import { summarizeShareAnswer } from '../src/share-summary.js';
import { triggerNewEpisodesWorkflow } from '../src/github-dispatch.js';
import {
  APPROVAL_EMOJI,
  episodeFromThreadName,
  selectApprovedComments,
  formatSyncReply,
  type SyncComment,
  type SyncSummary,
  type SyncResultEntry,
  type ThreadMessage,
} from '../src/thread-notes.js';

dotenv.config({ path: '.env.local' });
dotenv.config();

const token = process.env.DISCORD_BOT_TOKEN;
const rawBaseUrl = process.env.DISCORD_SEARCH_BASE_URL
  || process.env.NEXT_PUBLIC_BASE_URL
  || 'http://localhost:3000';
const baseUrl = rawBaseUrl.replace(/\/+$/, '');
const clippyBlobBaseUrl = process.env.CLIPPY_BLOB_BASE_URL || process.env.BLOB_BASE_URL || '';
const clippyWebUrl = (process.env.CLIPPY_WEB_URL || 'https://clippy-web-nine.vercel.app').replace(/\/+$/, '');
const githubDispatchToken = process.env.GITHUB_DISPATCH_TOKEN || '';
const episodeTriggerRole = process.env.EPISODE_TRIGGER_ROLE || 'hosts';
const episodesRunUrl =
  'https://github.com/jbennygold/transcript-app/actions/workflows/new-episodes.yml';

if (!token) {
  console.error('Missing DISCORD_BOT_TOKEN in env.');
  process.exit(1);
}

type TranscriptSource = {
  episodeTitle: string;
  episodeNumber?: number;
  speakers: string;
  startTimestamp: string;
  endTimestamp: string;
  text: string;
  score: number;
};

type MetadataSource = {
  film: string;
  season: number;
  episode: number;
  releaseDate: string;
  guest: string | null;
  reviewer: string;
  relevantFields: Record<string, string>;
};

type SearchResponse = {
  answer: string;
  queryType: 'factual' | 'interpretive' | 'hybrid';
  sources: {
    transcripts?: TranscriptSource[];
    metadata?: MetadataSource[];
  };
};

type ClipIndex = {
  generatedAt: string;
  totalEpisodes: number;
  totalClips: number;
  episodes: {
    episodeNumber: number;
    episodeName: string;
    film: string;
    clipCount: number;
    analyzedAt: string;
  }[];
};

type PublishedClip = {
  id: string;
  episodeNumber: number;
  episodeName: string;
  title: string;
  description: string;
  category: string;
  speakers: string[];
  startTimestamp: string;
  endTimestamp: string;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  rank: number;
  confidence: number;
  transcriptExcerpt: string;
  clipBlobUrl: string;
};

type PublishedAnalysis = {
  episodeNumber: number;
  episodeName: string;
  film: string;
  analyzedAt: string;
  modelUsed: string;
  clips: PublishedClip[];
};

type GuestEpisode = {
  film: string;
  episodeNumber: number | string;
  pod: string;
  season: number;
  releaseDate: string;
};

type GuestResponse = {
  guest: string;
  episodes: GuestEpisode[];
};

type KevResponse = {
  film: string;
  episodeNumber: number | null;
  pod: string | null;
  question: string;
  source: 'metadata' | 'generated';
};

type CrewMatch = {
  film: string;
  episodeNumber: number | string;
  pod: string;
  season: number;
  releaseDate: string;
  roles: string[];
};

type CrewResponse = {
  name: string;
  matches: CrewMatch[];
};

type StatsResponse = {
  film: string;
  episodeNumber: number | string | null;
  pod: string;
  season: number;
  releaseDate: string;
  guest: string | null;
  mmmCount: number;
  thatsGreatCount: number;
  notableMoments: string | null;
  showLink: string | null;
};

type TildaResponse = {
  film: string;
  episodeNumber: number | null;
  pod: string | null;
  tildaH: string | null;
  tildaJason: string | null;
  tildaGuest: string | null;
  tildaCorey: string | null;
  source: 'metadata' | 'generated';
};

type SynopsisResponse = {
  film: string;
  episodeNumber: number | null;
  episodeName: string | null;
  pod: string | null;
  timestamp: string | null;
  synopsis: string;
  source: 'transcript' | 'generated';
};

type TriviaResponse = {
  film: string;
  episodeNumber: number | null;
  episodeName: string | null;
  pod: string | null;
  speaker: string | null;
  timestamp: string | null;
  quote: string | null;
  fact: string;
  source: 'transcript' | 'generated';
};

type PlaylistSongMention = {
  song: string;
  artist: string;
  context: string;
  quote: string;
  timestamp: string;
};

type PlaylistSpotifyTrack = {
  name: string;
  artist: string;
  trackUrl: string;
  durationMs: number;
};

type PlaylistResponse = {
  film: string;
  episodeNumber: number | null;
  mentionedSongs: PlaylistSongMention[];
  soundtrack: {
    albumUrl: string;
    albumName: string;
    albumArt: string | null;
    topTracks: PlaylistSpotifyTrack[];
  } | null;
};

type CachedResult = {
  shareId: string;
  shareUrl: string;
  query: string;
  answer: string;
  summary: string | null;
  sources: SearchResponse['sources'];
  createdAt: number;
};

const CACHE_TTL_MS = 15 * 60 * 1000;
const resultCache = new Map<string, CachedResult>();

function parseEpisodeNumber(clipId: string): number | null {
  const match = clipId.match(/^ep(\d+)-clip-/);
  return match ? parseInt(match[1], 10) : null;
}

function trimText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 3).trim()}...`;
}

function buildContextualQuery(userQuery: string, cached: CachedResult): string {
  const contextAnswer = cached.summary || cached.answer;
  const trimmedAnswer = trimText(contextAnswer, 600);
  const trimmedQuestion = trimText(cached.query, 200);

  return `${userQuery}\n\nContext:\nQ: ${trimmedQuestion}\nA: ${trimmedAnswer}`;
}

function buildClippyUrl(path: string): string | null {
  if (!clippyBlobBaseUrl) {
    return null;
  }
  const base = clippyBlobBaseUrl.replace(/\/+$/, '');
  return `${base}/clippy/${path}`;
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) {
    let message: string;
    try {
      const body = (await response.json()) as { error?: string };
      message = body.error ?? `Request failed (${response.status})`;
    } catch {
      message = `Request failed (${response.status})`;
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

function pickRandomEpisode(index: ClipIndex) {
  let target = Math.floor(Math.random() * index.totalClips);
  for (const episode of index.episodes) {
    if (target < episode.clipCount) {
      return episode;
    }
    target -= episode.clipCount;
  }
  return index.episodes[index.episodes.length - 1];
}

function pickRandomClip(clips: PublishedClip[]): PublishedClip {
  const preferred = clips.filter((clip) => clip.confidence >= 0.7);
  const pool = preferred.length > 0 ? preferred : clips;
  return pool[Math.floor(Math.random() * pool.length)];
}

async function getRandomClip(): Promise<{ clip: PublishedClip; analysis: PublishedAnalysis }> {
  const indexUrl = buildClippyUrl('index.json');
  if (!indexUrl) {
    throw new Error('Clippy blob base URL not configured');
  }

  const index = await fetchJson<ClipIndex>(indexUrl);
  if (!index.episodes.length || index.totalClips === 0) {
    throw new Error('No clips available');
  }

  const episode = pickRandomEpisode(index);
  const analysisUrl = buildClippyUrl(`analyses/episode_${episode.episodeNumber}.json`);
  if (!analysisUrl) {
    throw new Error('Clippy blob base URL not configured');
  }

  const analysis = await fetchJson<PublishedAnalysis>(analysisUrl);
  if (!analysis.clips.length) {
    throw new Error('No clips available');
  }

  return { clip: pickRandomClip(analysis.clips), analysis };
}

async function postJson<T>(url: string, payload: unknown): Promise<T> {
  const body = Buffer.from(JSON.stringify(payload), 'utf-8');
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': body.length.toString(),
    },
    body,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: 'Search failed' }));
    throw new Error(error.error || 'Search failed');
  }
  return response.json();
}

async function fetchSearch(query: string): Promise<SearchResponse> {
  return postJson<SearchResponse>(`${baseUrl}/api/search`, { query });
}

async function fetchSynopsis(film: string): Promise<SynopsisResponse> {
  return fetchJson<SynopsisResponse>(`${baseUrl}/api/synopsis?film=${encodeURIComponent(film)}`);
}

async function fetchTilda(film: string): Promise<TildaResponse> {
  return fetchJson<TildaResponse>(`${baseUrl}/api/tilda?film=${encodeURIComponent(film)}`);
}

function buildTildaEmbed(film: string, data: TildaResponse) {
  const isReal = data.source === 'metadata';
  const embed = new EmbedBuilder()
    .setTitle(`Who would Tilda Swinton play in ${data.film || film}?`)
    .setColor(isReal ? 0x5865f2 : 0x57f287)
    .setFooter({
      text: isReal ? 'Escape Hatch Pod — Tilda question' : 'AI generated (film not yet covered)',
    });

  if (data.tildaH) embed.addFields({ name: 'Haitch', value: data.tildaH, inline: true });
  if (data.tildaJason) embed.addFields({ name: 'Jason', value: data.tildaJason, inline: true });
  if (data.tildaGuest) embed.addFields({ name: 'Guest', value: data.tildaGuest, inline: true });
  if (data.tildaCorey) embed.addFields({ name: 'Corey', value: data.tildaCorey, inline: true });

  if (data.episodeNumber !== null) {
    embed.addFields({
      name: 'Episode',
      value: `Escape Hatch #${data.episodeNumber}`,
    });
  }

  return embed;
}

async function fetchGuest(name: string): Promise<GuestResponse> {
  return fetchJson<GuestResponse>(`${baseUrl}/api/guest?name=${encodeURIComponent(name)}`);
}

async function fetchKev(film: string): Promise<KevResponse> {
  return fetchJson<KevResponse>(`${baseUrl}/api/kev?film=${encodeURIComponent(film)}`);
}

async function fetchStats(film?: string, episode?: number): Promise<StatsResponse> {
  const query = episode ? `episode=${episode}` : `film=${encodeURIComponent(film!)}`;
  return fetchJson<StatsResponse>(`${baseUrl}/api/stats?${query}`);
}

async function fetchCrew(name: string): Promise<CrewResponse> {
  return fetchJson<CrewResponse>(`${baseUrl}/api/crew?name=${encodeURIComponent(name)}`);
}

async function fetchPlaylist(film: string): Promise<PlaylistResponse> {
  return fetchJson<PlaylistResponse>(`${baseUrl}/api/playlist?film=${encodeURIComponent(film)}`);
}

async function fetchTrivia(film: string | null): Promise<TriviaResponse> {
  const query = film ? `?film=${encodeURIComponent(film)}` : '';
  return fetchJson<TriviaResponse>(`${baseUrl}/api/trivia${query}`);
}

interface NoteResponse {
  ok?: boolean;
  id?: string;
  episode?: string;
  error?: string;
}

async function submitNote(note: string, ep: string | null, submittedBy: string): Promise<NoteResponse> {
  const key = process.env.EH_BOT_KEY;
  if (!key) return { error: 'EH_BOT_KEY is not configured on the bot.' };

  const res = await fetch(`${baseUrl}/api/episode-notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-eh-key': key },
    body: JSON.stringify({ note, submittedBy, ...(ep ? { episode: ep } : {}) }),
  });

  const data = (await res.json().catch(() => ({}))) as NoteResponse;
  if (!res.ok) return { error: data.error ?? `Request failed (${res.status})` };
  return data;
}

interface OpenEpisodeResponse {
  open?: { episode: string; film: string; threadId: string | null } | null;
  error?: string;
}

interface SyncResponse {
  ok?: boolean;
  summary?: SyncSummary;
  results?: SyncResultEntry[];
  error?: string;
}

/** The app rejects (400) the entire batch at 51+ comments — it never truncates. */
const MAX_SYNC_COMMENTS = 50;

async function fetchOpenEpisode(): Promise<OpenEpisodeResponse> {
  const key = process.env.EH_BOT_KEY;
  if (!key) return { error: 'EH_BOT_KEY is not configured on the bot.' };

  const res = await fetch(`${baseUrl}/api/episode-notes/open`, {
    headers: { 'x-eh-key': key },
  });
  const data = (await res.json().catch(() => ({}))) as OpenEpisodeResponse;
  if (!res.ok) return { error: data.error ?? `Request failed (${res.status})` };
  return data;
}

async function syncNotes(episode: string, comments: SyncComment[]): Promise<SyncResponse> {
  const key = process.env.EH_BOT_KEY;
  if (!key) return { error: 'EH_BOT_KEY is not configured on the bot.' };

  const res = await fetch(`${baseUrl}/api/episode-notes/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-eh-key': key },
    body: JSON.stringify({ episode, comments }),
  });
  const data = (await res.json().catch(() => ({}))) as SyncResponse;
  if (!res.ok) return { error: data.error ?? `Request failed (${res.status})` };
  return data;
}

function buildPlaylistEmbed(film: string, data: PlaylistResponse) {
  const embed = new EmbedBuilder()
    .setTitle(`Playlist: ${data.film}`)
    .setColor(0x1DB954); // Spotify green

  // Mentioned songs — split across multiple fields if needed (each field max 1024 chars)
  if (data.mentionedSongs.length > 0) {
    const fieldBaseName = data.episodeNumber
      ? `Mentioned in Episode #${data.episodeNumber}`
      : 'Mentioned in Episode';

    const songLines = data.mentionedSongs.map(
      s => `• **${s.song}** — ${s.artist} (${s.timestamp})\n  _${s.context}_`
    );

    // Pack lines into fields, respecting 1024-char limit per field
    const fields: { name: string; value: string }[] = [];
    let current = '';
    for (const line of songLines) {
      const next = current ? current + '\n' + line : line;
      if (next.length > 1024) {
        if (current) fields.push({ name: fields.length === 0 ? fieldBaseName : '\u200b', value: current });
        current = line.length > 1024 ? line.substring(0, 1020) + '...' : line;
      } else {
        current = next;
      }
    }
    if (current) fields.push({ name: fields.length === 0 ? fieldBaseName : '\u200b', value: current });

    embed.addFields(...fields);
  }

  // Official Spotify soundtrack — compact if mentions took a lot of space
  if (data.soundtrack) {
    const albumLink = `[Full Album on Spotify](${data.soundtrack.albumUrl})`;
    // Decide how many tracks to show based on how many mention fields we used
    const mentionFieldCount = data.mentionedSongs.length > 0 ? Math.ceil(data.mentionedSongs.length / 5) : 0;
    const maxTracks = mentionFieldCount > 2 ? 5 : 10;

    const trackLines = data.soundtrack.topTracks.slice(0, maxTracks).map(
      t => `• [${t.name}](${t.trackUrl}) — ${t.artist}`
    );
    let value = trackLines.join('\n') + `\n\n${albumLink}`;
    if (value.length > 1024) {
      // Keep removing tracks until it fits, always keeping album link
      while (trackLines.length > 1 && (trackLines.join('\n') + `\n\n${albumLink}`).length > 1020) {
        trackLines.pop();
      }
      value = trackLines.join('\n') + `\n\n${albumLink}`;
    }
    embed.addFields({ name: 'Official Soundtrack', value });

    if (data.soundtrack.albumArt) {
      embed.setThumbnail(data.soundtrack.albumArt);
    }
  }

  if (data.mentionedSongs.length === 0 && !data.soundtrack) {
    embed.setDescription(`No music references found for "${film}".`);
  }

  return embed;
}

function buildGuestEmbed(data: GuestResponse) {
  const lines = data.episodes.map((e) => {
    return `**#${e.episodeNumber}** — ${e.film}`;
  });

  const MAX_LINES = 20;
  let description = lines.slice(0, MAX_LINES).join('\n');
  if (lines.length > MAX_LINES) {
    description += `\n_...and ${lines.length - MAX_LINES} more_`;
  }

  return new EmbedBuilder()
    .setTitle(`Episodes with ${data.guest}`)
    .setDescription(description)
    .setColor(0x5865f2)
    .setFooter({ text: `${data.episodes.length} episode${data.episodes.length !== 1 ? 's' : ''}` });
}

function buildKevEmbed(film: string, data: KevResponse) {
  const isReal = data.source === 'metadata';
  const embed = new EmbedBuilder()
    .setTitle(`Kev's Question — ${data.film || film}`)
    .setDescription(`*"${data.question}"*`)
    .setColor(isReal ? 0x5865f2 : 0x57f287)
    .setFooter({ text: isReal ? "Kev's actual question" : "Kev's question (AI generated)" });

  if (data.episodeNumber !== null) {
    embed.addFields({ name: 'Episode', value: `Escape Hatch #${data.episodeNumber}`, inline: true });
  }

  return embed;
}

function buildStatsEmbed(data: StatsResponse) {
  const embed = new EmbedBuilder()
    .setTitle(`${data.film}`)
    .setColor(0x5865f2)
    .addFields(
      { name: 'Episode', value: `#${data.episodeNumber} — Season ${data.season}`, inline: true },
      { name: 'Released', value: data.releaseDate.slice(0, 10), inline: true },
    );

  if (data.guest) embed.addFields({ name: 'Guest', value: data.guest, inline: true });
  if (data.mmmCount > 0) embed.addFields({ name: 'MMMs', value: String(data.mmmCount), inline: true });
  if (data.thatsGreatCount > 0) embed.addFields({ name: "That's Greats", value: String(data.thatsGreatCount), inline: true });
  if (data.notableMoments) embed.addFields({ name: 'Notable Moments', value: trimText(data.notableMoments, 500) });
  if (data.showLink) embed.addFields({ name: 'Listen', value: data.showLink });

  return embed;
}

function buildCrewEmbed(data: CrewResponse) {
  const MAX_LINES = 20;
  const lines = data.matches.map((m) => {
    const role = m.roles.join('/');
    return `**#${m.episodeNumber}** — ${m.film} *(${role})*`;
  });

  let description = lines.slice(0, MAX_LINES).join('\n');
  if (lines.length > MAX_LINES) {
    description += `\n_...and ${lines.length - MAX_LINES} more_`;
  }

  return new EmbedBuilder()
    .setTitle(`Episodes featuring ${data.name}`)
    .setDescription(description)
    .setColor(0x5865f2)
    .setFooter({ text: `${data.matches.length} episode${data.matches.length !== 1 ? 's' : ''}` });
}

function buildSynopsisEmbed(film: string, data: SynopsisResponse) {
  const isReal = data.source === 'transcript';
  const embed = new EmbedBuilder()
    .setTitle(data.film || film)
    .setDescription(trimText(data.synopsis, 4000))
    .setColor(isReal ? 0x5865f2 : 0x57f287)
    .setFooter({
      text: isReal ? "Haitch's actual synopsis" : "Synopsis in Haitch's style (AI generated)",
    });

  if (data.episodeNumber !== null) {
    const epTitle = data.episodeName ?? data.film;
    const timestamp = data.timestamp ? ` (${data.timestamp})` : '';
    embed.addFields({
      name: 'Episode',
      value: `Escape Hatch #${data.episodeNumber} — ${epTitle}${timestamp}`,
    });
  }

  return embed;
}

function buildTriviaEmbed(film: string, data: TriviaResponse) {
  const isReal = data.source === 'transcript';
  const embed = new EmbedBuilder()
    .setTitle(`Trivia: ${data.film || film}`)
    .setDescription(trimText(data.fact, 4000))
    .setColor(isReal ? 0x5865f2 : 0x57f287)
    .setFooter({
      text: isReal
        ? 'From the pod — Escape Hatch Pod trivia'
        : 'General film trivia (AI generated, not from the pod)',
    });

  if (isReal && data.episodeNumber !== null) {
    const epTitle = data.episodeName ?? data.film;
    const who = data.speaker ? `${data.speaker}` : 'the pod';
    const at = data.timestamp ? ` at ${data.timestamp}` : '';
    embed.addFields({
      name: 'Heard on',
      value: `Escape Hatch #${data.episodeNumber} — ${epTitle} (${who}${at})`,
    });
    if (data.quote) {
      embed.addFields({ name: 'They said', value: `> ${trimText(data.quote, 1000)}` });
    }
  }

  return embed;
}

async function createShare(query: string, result: SearchResponse): Promise<{ shareUrl: string; shareId: string }> {
  const data = await postJson<{ url: string; id: string }>(`${baseUrl}/api/share`, { query, result });
  return { shareUrl: `${baseUrl}${data.url}`, shareId: data.id };
}

async function buildEmbed(query: string, result: SearchResponse, shareUrl: string, shareId: string) {
  let summary: string | null = null;
  try {
    summary = await summarizeShareAnswer({
      query,
      answer: result.answer,
      maxChars: 900,
    });
  } catch (error) {
    console.warn('Failed to generate summary:', error);
  }

  const embed = new EmbedBuilder()
    .setTitle(trimText(query, 256))
    .setDescription(summary || trimText(result.answer, 900))
    .setColor(0x5865f2)
    .setFooter({ text: 'Escape Hatch Podcast Search' });

  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Answer')
      .setStyle(ButtonStyle.Link)
      .setURL(shareUrl)
  );

  buttons.addComponents(
    new ButtonBuilder()
      .setCustomId(`pdc_follow:${shareId}`)
      .setLabel('Follow-up')
      .setStyle(ButtonStyle.Primary)
  );

  buttons.addComponents(
    new ButtonBuilder()
      .setCustomId(`pdc_up:${shareId}`)
      .setLabel('👍')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pdc_down:${shareId}`)
      .setLabel('👎')
      .setStyle(ButtonStyle.Secondary)
  );

  return { embed, buttons, summary };
}

function buildQuoteEmbed(clip: PublishedClip, analysis: PublishedAnalysis) {
  const description = trimText(clip.transcriptExcerpt || clip.description || clip.title, 900);
  const embed = new EmbedBuilder()
    .setTitle(trimText(clip.title || 'Random Quote', 256))
    .setDescription(description)
    .setColor(0x5865f2)
    .addFields({
      name: 'Episode',
      value: `#${analysis.episodeNumber} — ${analysis.episodeName}`,
    })
    .setFooter({ text: 'Escape Hatch Podcast Quote' });

  const components: ActionRowBuilder<ButtonBuilder>[] = [];

  // Row 1: Link button (must be in its own row — can't mix link + non-link)
  const linkRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setLabel('Listen')
      .setStyle(ButtonStyle.Link)
      .setURL(`${clippyWebUrl}/clip/${clip.id}`)
  );
  components.push(linkRow);

  // Row 2: Vote + vote-with-note buttons
  const actionRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`quote_up:${clip.id}`)
      .setLabel('\u{1F44D}')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`quote_down:${clip.id}`)
      .setLabel('\u{1F44E}')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`quote_note_up:${clip.id}`)
      .setLabel('\u{1F44D} + Note')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`quote_note_down:${clip.id}`)
      .setLabel('\u{1F44E} + Note')
      .setStyle(ButtonStyle.Secondary),
  );
  components.push(actionRow);

  return { embed, components };
}

function cacheResult(
  shareId: string,
  shareUrl: string,
  query: string,
  result: SearchResponse,
  summary: string | null
) {
  resultCache.set(shareId, {
    shareId,
    shareUrl,
    query,
    answer: result.answer,
    summary,
    sources: result.sources,
    createdAt: Date.now(),
  });
}

function getCached(shareId: string): CachedResult | null {
  const cached = resultCache.get(shareId);
  if (!cached) {
    return null;
  }
  if (Date.now() - cached.createdAt > CACHE_TTL_MS) {
    resultCache.delete(shareId);
    return null;
  }
  return cached;
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.MessageContent],
});

client.once('clientReady', () => {
  console.log(`Discord bot logged in as ${client.user?.tag}`);
  console.log(`DISCORD_SEARCH_BASE_URL: ${baseUrl}`);
  if (baseUrl.includes('localhost')) {
    console.warn('Warning: Bot is configured to use localhost. Set DISCORD_SEARCH_BASE_URL to your public transcript-app URL.');
  }
});

// discord.js re-emits a rejected handler as 'error', and an 'error' event with
// no listener kills the process. Failed replies (e.g. an expired interaction)
// end up here.
client.on('error', (error) => {
  console.error('Discord client error:', error);
});

client.on('interactionCreate', async (interaction: Interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'pdc') {
        const query = interaction.options.getString('query', true);

        await interaction.deferReply();

        const result = await fetchSearch(query);
        const { shareUrl, shareId } = await createShare(query, result);
        const { embed, buttons, summary } = await buildEmbed(query, result, shareUrl, shareId);

        cacheResult(shareId, shareUrl, query, result, summary || null);

        await interaction.editReply({ embeds: [embed], components: [buttons] });
        return;
      }

      if (interaction.commandName === 'pdc-quote') {
        await interaction.deferReply();

        try {
          const { clip, analysis } = await getRandomClip();
          const { embed, components } = buildQuoteEmbed(clip, analysis);
          await interaction.editReply({ embeds: [embed], components });
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Quote unavailable';
          await interaction.editReply({
            content: `${message}. Set CLIPPY_BLOB_BASE_URL or BLOB_BASE_URL and publish clips.`,
          });
        }
        return;
      }

      if (interaction.commandName === 'pdc-synopsis') {
        const film = interaction.options.getString('movie', true).trim();
        await interaction.deferReply();
        try {
          const data = await fetchSynopsis(film);
          await interaction.editReply({ embeds: [buildSynopsisEmbed(film, data)] });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Could not fetch synopsis';
          await interaction.editReply({ content: msg });
        }
        return;
      }

      if (interaction.commandName === 'pdc-tilda') {
        const film = interaction.options.getString('movie', true).trim();
        await interaction.deferReply();
        try {
          const data = await fetchTilda(film);
          await interaction.editReply({ embeds: [buildTildaEmbed(film, data)] });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Could not fetch Tilda answer';
          await interaction.editReply({ content: msg });
        }
        return;
      }

      if (interaction.commandName === 'pdc-guest') {
        const name = interaction.options.getString('name', true).trim();
        await interaction.deferReply();
        try {
          const data = await fetchGuest(name);
          await interaction.editReply({ embeds: [buildGuestEmbed(data)] });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Could not find guest';
          await interaction.editReply({ content: msg });
        }
        return;
      }

      if (interaction.commandName === 'pdc-kev') {
        const film = interaction.options.getString('movie', true).trim();
        await interaction.deferReply();
        try {
          const data = await fetchKev(film);
          await interaction.editReply({ embeds: [buildKevEmbed(film, data)] });
        } catch (error) {
          const msg = error instanceof Error ? error.message : "Could not fetch Kev's question";
          await interaction.editReply({ content: msg });
        }
        return;
      }

      if (interaction.commandName === 'pdc-stats') {
        const query = interaction.options.getString('query', true).trim();
        await interaction.deferReply();
        try {
          const asEpisode = /^\d+$/.test(query) ? parseInt(query, 10) : null;
          let data: StatsResponse | null = null;
          if (asEpisode) {
            try { data = await fetchStats(undefined, asEpisode); } catch { /* fall through */ }
          }
          if (!data) data = await fetchStats(query);
          await interaction.editReply({ embeds: [buildStatsEmbed(data)] });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Could not fetch stats';
          await interaction.editReply({ content: msg });
        }
        return;
      }

      if (interaction.commandName === 'pdc-crew') {
        const name = interaction.options.getString('name', true).trim();
        await interaction.deferReply();
        try {
          const data = await fetchCrew(name);
          await interaction.editReply({ embeds: [buildCrewEmbed(data)] });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Could not fetch crew';
          await interaction.editReply({ content: msg });
        }
        return;
      }

      if (interaction.commandName === 'pdc-playlist') {
        const film = interaction.options.getString('movie', true).trim();
        await interaction.deferReply();
        try {
          const data = await fetchPlaylist(film);
          await interaction.editReply({ embeds: [buildPlaylistEmbed(film, data)] });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'No music references found for that film';
          await interaction.editReply({ content: msg });
        }
        return;
      }

      if (interaction.commandName === 'pdc-trivia') {
        const film = interaction.options.getString('movie')?.trim() || null;
        await interaction.deferReply();
        try {
          const data = await fetchTrivia(film);
          await interaction.editReply({ embeds: [buildTriviaEmbed(film ?? data.film, data)] });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Could not fetch trivia';
          await interaction.editReply({ content: msg });
        }
        return;
      }

      if (interaction.commandName === 'pdc-check-episodes') {
        // Role gate. inCachedGuild() narrows interaction.member to a GuildMember
        // whose roles.cache is populated (guilds are cached under the Guilds intent).
        if (!interaction.inCachedGuild()) {
          await interaction.reply({
            content: 'This command can only be used inside a server.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const hasRole = interaction.member.roles.cache.some(
          (r) => r.name.toLowerCase() === episodeTriggerRole.toLowerCase(),
        );
        if (!hasRole) {
          await interaction.reply({
            content: `You need the **${episodeTriggerRole}** role to run this.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        if (!githubDispatchToken) {
          await interaction.reply({
            content: 'Episode trigger isn’t configured (missing GITHUB_DISPATCH_TOKEN).',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        await interaction.deferReply();
        try {
          const result = await triggerNewEpisodesWorkflow(githubDispatchToken);
          if (result.ok) {
            await interaction.editReply({
              content:
                `✅ Started a new-episodes check. Follow it here: ${episodesRunUrl}\n` +
                'Results will be posted to #pod-data-central when transcription finishes.',
            });
          } else {
            await interaction.editReply({
              content: `❌ GitHub rejected the trigger (HTTP ${result.status}). Check the token/workflow config and try again.`,
            });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unknown error';
          await interaction.editReply({
            content: `❌ Failed to trigger the workflow: ${msg}`,
          });
        }
        return;
      }

      if (interaction.commandName === 'pdc-note') {
        const note = interaction.options.getString('note', true);
        const ep = interaction.options.getString('ep');
        await interaction.deferReply({ ephemeral: true });

        const result = await submitNote(note, ep, interaction.user.tag);
        if (result.error) {
          await interaction.editReply(`Could not save that note: ${result.error}`);
          return;
        }
        await interaction.editReply(
          `Noted for episode ${result.episode}. It goes to an admin for review before it reaches the sheet.`
        );
        return;
      }

      if (interaction.commandName === 'pdc-sync-notes') {
        if (!interaction.inCachedGuild()) {
          await interaction.reply({
            content: 'This command can only be used inside a server.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        // Same role gate as /pdc-check-episodes. A reaction is the approval,
        // so whoever runs the sync must be able to approve too.
        const hasRole = interaction.member.roles.cache.some(
          (r) => r.name.toLowerCase() === episodeTriggerRole.toLowerCase(),
        );
        if (!hasRole) {
          await interaction.reply({
            content: `You need the **${episodeTriggerRole}** role to run this.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const epOption = interaction.options.getString('ep');
        await interaction.deferReply();

        try {
          // Which thread: the one this command was run in, else the open one.
          // interaction.channel is a cache read — archived threads are evicted
          // from the cache (no Partials configured here), so a cache check
          // silently misses them and falls through to the wrong thread. Fetch
          // via REST instead so archived threads still resolve correctly.
          let thread: ThreadChannel | null = null;
          try {
            const invocationChannel = await interaction.client.channels.fetch(interaction.channelId);
            if (invocationChannel?.isThread()) {
              thread = invocationChannel as ThreadChannel;
            }
          } catch (error) {
            console.warn('Failed to fetch invocation channel:', error);
          }
          let openEpisode: string | null = null;
          let openThreadId: string | null = null;

          const open = await fetchOpenEpisode();
          if (open.error) {
            await interaction.editReply(`Could not read the open episode: ${open.error}`);
            return;
          }
          openEpisode = open.open?.episode ?? null;
          openThreadId = open.open?.threadId ?? null;

          if (!thread) {
            if (!openThreadId) {
              await interaction.editReply(
                'No thread to sync. Run this inside an episode thread, or open an episode first.'
              );
              return;
            }
            const fetched = await interaction.client.channels.fetch(openThreadId);
            if (!fetched || !fetched.isThread()) {
              await interaction.editReply(
                `Could not open thread ${openThreadId}. Run this command inside the thread instead.`
              );
              return;
            }
            thread = fetched as ThreadChannel;
          }

          // Which episode: ep: wins, then the pointer if this IS the open
          // thread, then the thread name. Never guess — a wrong episode writes
          // to the wrong sheet row.
          const episode =
            epOption?.trim() ||
            (thread.id === openThreadId ? openEpisode : null) ||
            episodeFromThreadName(thread.name);
          if (!episode) {
            await interaction.editReply(
              'Could not work out which episode this thread is for. Re-run with `ep:` set.'
            );
            return;
          }

          const archived = thread.archived === true;
          const fetchedMessages = await thread.messages.fetch({ limit: 100 });

          const flattened: ThreadMessage[] = [];
          for (const m of fetchedMessages.values()) {
            let approvedByAdmin = false;
            for (const emoji of APPROVAL_EMOJI) {
              const reaction = m.reactions.cache.find((r) => r.emoji.name === emoji);
              if (!reaction) continue;
              // Reaction users are not cached; this is a REST call, not a
              // gateway subscription.
              const users = await reaction.users.fetch();
              for (const u of users.values()) {
                const member = await thread.guild.members.fetch(u.id).catch((error) => {
                  console.warn(`Failed to fetch guild member ${u.id} for sync approval check:`, error);
                  return null;
                });
                if (
                  member?.roles.cache.some(
                    (r) => r.name.toLowerCase() === episodeTriggerRole.toLowerCase(),
                  )
                ) {
                  approvedByAdmin = true;
                  break;
                }
              }
              if (approvedByAdmin) break;
            }
            flattened.push({
              id: m.id,
              authorTag: m.author.tag,
              authorIsBot: m.author.bot,
              content: m.content,
              approvedByAdmin,
            });
          }

          // fetch() returns newest-first; read the thread in the order it was written.
          flattened.reverse();

          const comments = selectApprovedComments(flattened, thread.id);
          if (comments.length === 0) {
            await interaction.editReply(
              formatSyncReply(
                episode,
                { considered: 0, appended: 0, duplicate: 0, alreadySynced: 0, failed: 0 },
                archived,
              ),
            );
            return;
          }

          if (comments.length > MAX_SYNC_COMMENTS) {
            await interaction.editReply(
              `${comments.length} reacted comments — the sync limit is ${MAX_SYNC_COMMENTS}. ` +
              `Remove some reactions and run this again; ` +
              `already-synced comments are skipped, so nothing duplicates.`
            );
            return;
          }

          const result = await syncNotes(episode, comments);
          if (result.error || !result.summary) {
            await interaction.editReply(
              `Sync didn't complete: ${result.error ?? 'the app returned no summary'}. ` +
              `It's safe to run this again — comments already synced are skipped, not duplicated.`,
            );
            return;
          }

          await interaction.editReply(formatSyncReply(episode, result.summary, archived, result.results));
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unknown error';
          await interaction.editReply(`Sync failed: ${msg}`);
        }
        return;
      }
    }

    if (interaction.isButton()) {
      const [action, shareId] = interaction.customId.split(':');

      if (action === 'pdc_follow') {
        const modal = new ModalBuilder()
          .setCustomId(`pdc_follow_modal:${shareId}:${interaction.message?.id ?? ''}`)
          .setTitle('Ask a follow-up');

        const input = new TextInputBuilder()
          .setCustomId('followup_query')
          .setLabel('Your follow-up question')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('e.g., What did they say about the guest?')
          .setMaxLength(120)
          .setRequired(true);

        const row = new ActionRowBuilder<TextInputBuilder>().addComponents(input);
        modal.addComponents(row);

        await interaction.showModal(modal);
        return;
      }

      // --- Clip vote buttons ---
      if (action === 'quote_up' || action === 'quote_down') {
        const clipId = interaction.customId.split(':').slice(1).join(':');
        const episodeNumber = parseEpisodeNumber(clipId);
        if (!episodeNumber) {
          await interaction.reply({
            content: 'Could not parse clip ID. Use /pdc-quote again.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        // Discord drops the interaction if it isn't answered within 3 seconds.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          await postJson(`${clippyWebUrl}/api/feedback`, {
            clipId,
            episodeNumber,
            vote: action === 'quote_up' ? 'up' : 'down',
            comment: '',
            source: 'discord',
          });
          await interaction.editReply({ content: 'Thanks for the feedback!' });
        } catch (error) {
          console.error('Failed to submit clip feedback:', error);
          await interaction.editReply({
            content: 'Failed to submit feedback. Try again later.',
          });
        }
        return;
      }

      if (action === 'quote_note_up' || action === 'quote_note_down') {
        const clipId = interaction.customId.split(':').slice(1).join(':');
        const episodeNumber = parseEpisodeNumber(clipId);
        if (!episodeNumber) {
          await interaction.reply({
            content: 'Could not parse clip ID. Use /pdc-quote again.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const vote = action === 'quote_note_up' ? 'up' : 'down';
        const modal = new ModalBuilder()
          .setCustomId(`quote_note_modal:${vote}:${clipId}`)
          .setTitle(vote === 'up' ? 'Add note (\u{1F44D})' : 'Add note (\u{1F44E})');

        const noteInput = new TextInputBuilder()
          .setCustomId('quote_comment')
          .setLabel('Note')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('e.g., Great timing')
          .setMaxLength(200)
          .setRequired(false);

        modal.addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(noteInput),
        );

        await interaction.showModal(modal);
        return;
      }

      // --- Search result buttons ---
      const cached = getCached(shareId);
      if (!cached) {
        await interaction.reply({
          content: 'This result has expired. Please run the command again.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (action === 'pdc_up') {
        await interaction.reply({ content: 'Thanks for the feedback!', flags: MessageFlags.Ephemeral });
        try {
          await postJson(`${baseUrl}/api/feedback`, {
            name: interaction.user.tag,
            query: cached.query,
            answer: cached.summary || cached.answer,
            rating: 'good',
            source: 'discord',
            shareUrl: cached.shareUrl,
          });
        } catch (error) {
          console.error('Failed to store feedback:', error);
        }
        return;
      }

      if (action === 'pdc_down') {
        const modal = new ModalBuilder()
          .setCustomId(`pdc_down_modal:${shareId}`)
          .setTitle("What could be better?");

        const input = new TextInputBuilder()
          .setCustomId('pdc_comment')
          .setLabel('Comment (optional)')
          .setStyle(TextInputStyle.Short)
          .setPlaceholder('e.g., Wrong episode, off topic')
          .setMaxLength(200)
          .setRequired(false);

        modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
        await interaction.showModal(modal);
        return;
      }
    }

    if (interaction.isModalSubmit()) {
      // --- Search result thumbs-down modal ---
      if (interaction.customId.startsWith('pdc_down_modal:')) {
        const shareId = interaction.customId.slice('pdc_down_modal:'.length);
        const cached = getCached(shareId);
        if (!cached) {
          await interaction.reply({
            content: 'This result has expired. Please run the command again.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const comment = interaction.fields.getTextInputValue('pdc_comment').trim();
        await interaction.reply({ content: "Thanks \u2014 we'll use this to improve.", flags: MessageFlags.Ephemeral });

        try {
          await postJson(`${baseUrl}/api/feedback`, {
            name: interaction.user.tag,
            query: cached.query,
            answer: cached.summary || cached.answer,
            rating: 'bad',
            comment: comment || undefined,
            source: 'discord',
            shareUrl: cached.shareUrl,
          });
        } catch (error) {
          console.error('Failed to store feedback:', error);
        }
        return;
      }

      // --- Clip note modal ---
      if (interaction.customId.startsWith('quote_note_modal:')) {
        // Format: quote_note_modal:{up|down}:{clipId}
        const payload = interaction.customId.slice('quote_note_modal:'.length);
        const colonIdx = payload.indexOf(':');
        const vote = payload.slice(0, colonIdx);
        const clipId = payload.slice(colonIdx + 1);
        const episodeNumber = parseEpisodeNumber(clipId);
        if (!episodeNumber) {
          await interaction.reply({
            content: 'Could not parse clip ID. Use /pdc-quote again.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }

        const comment = interaction.fields.getTextInputValue('quote_comment').trim();

        // Discord drops the interaction if it isn't answered within 3 seconds.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          await postJson(`${clippyWebUrl}/api/feedback`, {
            clipId,
            episodeNumber,
            vote,
            comment,
            source: 'discord',
          });
          await interaction.editReply({ content: 'Feedback saved!' });
        } catch (error) {
          console.error('Failed to submit clip feedback:', error);
          await interaction.editReply({
            content: 'Failed to submit feedback. Try again later.',
          });
        }
        return;
      }

      if (!interaction.customId.startsWith('pdc_follow_modal:')) {
        return;
      }

      const modalPayload = interaction.customId.slice('pdc_follow_modal:'.length);
      const [shareId, messageId] = modalPayload.split(':');
      if (!shareId) {
        await interaction.reply({
          content: 'This result has expired. Please run the command again.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const query = interaction.fields.getTextInputValue('followup_query').trim();
      if (!query) {
        await interaction.reply({ content: 'Please enter a follow-up question.', flags: MessageFlags.Ephemeral });
        return;
      }

      const cached = getCached(shareId);
      if (!cached) {
        await interaction.reply({
          content: 'This result has expired. Please run the command again.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.deferReply({ ephemeral: true });

      const contextualQuery = buildContextualQuery(query, cached);
      const result = await fetchSearch(contextualQuery);
      const { shareUrl, shareId: nextShareId } = await createShare(query, result);
      const { embed, buttons, summary } = await buildEmbed(query, result, shareUrl, nextShareId);

      cacheResult(nextShareId, shareUrl, query, result, summary || null);

      let updated = false;
      if (interaction.channel && messageId) {
        try {
          const message = await interaction.channel.messages.fetch(messageId);
          await message.edit({ embeds: [embed], components: [buttons] });
          updated = true;
        } catch (error) {
          console.warn('Failed to update original message:', error);
        }
      }

      if (updated) {
        await interaction.editReply({ content: 'Updated the answer above.' });
      } else {
        await interaction.editReply({ content: 'Here is your follow-up:', embeds: [embed], components: [buttons] });
      }
    }
  } catch (error) {
    console.error('Discord interaction failed:', error);
    if (interaction.isRepliable()) {
      const message = error instanceof Error ? error.message : 'Unexpected error';
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: message });
      } else {
        await interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
      }
    }
  }
});

client.login(token);
