const DEFAULT_API_BASE = 'https://jio.shnwaz.dev';
const DEFAULT_LEGACY_API_BASE = 'https://saavnapi-nine.vercel.app';
const REQUEST_TIMEOUT_MS = 10_000;

function cleanBaseUrl(value, fallback) {
    const raw = String(value || fallback).trim();
    return raw.replace(/\/+$/, '');
}

function getApiBases() {
    const primary = cleanBaseUrl(process.env.JIOSAAVN_API_BASE_URL, DEFAULT_API_BASE);
    const legacy = cleanBaseUrl(process.env.JIOSAAVN_LEGACY_API_BASE_URL, DEFAULT_LEGACY_API_BASE);
    return [...new Set([primary, legacy])];
}

async function requestJson(url) {
    const response = await fetch(url, {
        headers: {
            Accept: 'application/json',
            'User-Agent': 'KaXro-Discord-Music-Bot/1.0',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
        throw new Error(`JioSaavn API returned HTTP ${response.status}`);
    }

    return response.json();
}

function unwrapPayload(payload) {
    let current = payload;
    for (let depth = 0; depth < 3; depth += 1) {
        if (!current || typeof current !== 'object' || Array.isArray(current)) {
            break;
        }
        if (current.success === false) {
            return null;
        }
        if (current.data !== undefined) {
            current = current.data;
            continue;
        }
        if (current.song !== undefined) {
            current = current.song;
            continue;
        }
        break;
    }
    return current;
}

function getSearchResults(payload) {
    const unwrapped = unwrapPayload(payload);
    if (Array.isArray(unwrapped)) {
        return unwrapped;
    }
    if (!unwrapped || typeof unwrapped !== 'object') {
        return [];
    }

    const possibleArrays = [
        unwrapped.results,
        unwrapped.songs?.data,
        unwrapped.songs?.results,
        unwrapped.data?.results,
        unwrapped.data?.songs?.data,
        unwrapped.data?.songs?.results,
    ];
    return possibleArrays.find(Array.isArray) || [];
}

function normalizeImage(image) {
    if (typeof image === 'string') {
        return image;
    }
    if (Array.isArray(image)) {
        return image.find((item) => typeof item === 'string')
            || image.find((item) => item?.url)?.url
            || null;
    }
    if (image && typeof image === 'object') {
        return image.url || image.link || image['500x500'] || image['150x150'] || null;
    }
    return null;
}

function normalizeArtists(song) {
    const primary = song?.artists?.primary;
    if (Array.isArray(primary) && primary.length) {
        return primary.map((artist) => artist?.name).filter(Boolean).join(', ');
    }

    return song?.more_info?.singers
        || song?.singers
        || song?.subtitle
        || song?.artist
        || song?.artists?.all?.map((artist) => artist?.name).filter(Boolean).join(', ')
        || 'Unknown artist';
}

function isDirectAudioUrl(value) {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) {
        return false;
    }

    try {
        const parsed = new URL(value);
        return /\.(?:mp3|m4a|aac|ogg|opus|wav|flac)(?:$|[?#])/i.test(parsed.href)
            || /(?:^|\.)saavncdn\.com$/i.test(parsed.hostname)
            || /\/stream(?:\/|$)/i.test(parsed.pathname);
    } catch {
        return false;
    }
}

function getAudioCandidates(song) {
    const sources = [
        song?.downloadUrl,
        song?.download_url,
        song?.more_info?.encrypted_media_url,
        song?.more_info?.url,
    ];

    const candidates = [];
    for (const source of sources) {
        if (isDirectAudioUrl(source)) {
            candidates.push({ quality: 0, url: source });
        } else if (Array.isArray(source)) {
            for (const item of source) {
                const url = item?.url || item?.link || item?.downloadUrl;
                if (!isDirectAudioUrl(url)) {
                    continue;
                }
                const qualityText = String(item?.quality || item?.bitrate || '0');
                const quality = Number.parseInt(qualityText.match(/\d+/)?.[0] || '0', 10);
                candidates.push({ quality: Number.isFinite(quality) ? quality : 0, url });
            }
        }
    }

    // In older JioSaavn responses `url` is a CDN audio file. In newer
    // responses it is usually a song page, so only accept recognizable audio URLs.
    if (isDirectAudioUrl(song?.url)) {
        candidates.push({ quality: 1, url: song.url });
    }

    const preferred = Number.parseInt(String(process.env.JIOSAAVN_AUDIO_QUALITY || '320').match(/\d+/)?.[0] || '320', 10);
    candidates.sort((a, b) => {
        const aDistance = a.quality > 0 ? Math.abs(a.quality - preferred) : Number.MAX_SAFE_INTEGER;
        const bDistance = b.quality > 0 ? Math.abs(b.quality - preferred) : Number.MAX_SAFE_INTEGER;
        return aDistance - bDistance;
    });

    return candidates.map((item) => item.url);
}

function normalizeSong(song) {
    if (!song || typeof song !== 'object') {
        return null;
    }

    const title = song.name || song.title || song.song;
    const audioUrls = getAudioCandidates(song);
    if (!title || !audioUrls.length) {
        return null;
    }

    const durationSeconds = Number(song.duration ?? song.more_info?.duration ?? 0);
    return {
        id: String(song.id || song.songid || song.token || ''),
        title: String(title),
        artist: normalizeArtists(song),
        album: song.album?.name || song.album || song.more_info?.album || '',
        url: song.url || song.perma_url || song.permalink || song.tiny_url || null,
        artwork: normalizeImage(song.image || song.image_url || song.artwork),
        durationMs: Number.isFinite(durationSeconds) && durationSeconds > 0
            ? durationSeconds * 1000
            : 0,
        audioUrl: audioUrls[0],
    };
}

async function fetchModernSearch(baseUrl, query) {
    const params = new URLSearchParams({ query, limit: '10', page: '0' });
    const payload = await requestJson(`${baseUrl}/api/search/songs?${params}`);
    return getSearchResults(payload);
}

async function fetchModernSongDetails(baseUrl, songId) {
    if (!songId) {
        return null;
    }
    const payload = await requestJson(`${baseUrl}/api/songs/${encodeURIComponent(songId)}`);
    const unwrapped = unwrapPayload(payload);
    if (Array.isArray(unwrapped)) {
        return unwrapped[0] || null;
    }
    return unwrapped?.song || unwrapped?.result || unwrapped;
}

async function searchModernApi(baseUrl, query) {
    const results = await fetchModernSearch(baseUrl, query);
    for (const result of results.slice(0, 8)) {
        let song = normalizeSong(result);
        if (song) {
            return song;
        }

        const songId = result?.id || result?.songid || result?.token;
        if (!songId) {
            continue;
        }

        try {
            const details = await fetchModernSongDetails(baseUrl, songId);
            song = normalizeSong(details);
            if (song) {
                return song;
            }
        } catch {
            // Continue to the next search result if one detail lookup fails.
        }
    }
    return null;
}

async function searchLegacyApi(baseUrl, query) {
    const params = new URLSearchParams({ query });
    const payload = await requestJson(`${baseUrl}/result/?${params}`);
    const results = getSearchResults(payload);
    const candidates = results.length ? results : [unwrapPayload(payload)];

    for (const candidate of candidates) {
        const song = normalizeSong(candidate);
        if (song) {
            return song;
        }
    }
    return null;
}

/** Search JioSaavn and return the first result with a direct, usable audio URL. */
export async function searchJioSaavnTrack(query) {
    const normalizedQuery = String(query || '').trim().slice(0, 200);
    if (!normalizedQuery) {
        return null;
    }

    const bases = getApiBases();
    for (let index = 0; index < bases.length; index += 1) {
        const baseUrl = bases[index];
        try {
            const result = index === 0
                ? await searchModernApi(baseUrl, normalizedQuery)
                : await searchLegacyApi(baseUrl, normalizedQuery);
            if (result?.audioUrl) {
                return result;
            }
        } catch {
            // Try the next configured public API before giving up to Lavalink search.
        }
    }

    return null;
}

export function applyJioSaavnMetadata(playableTrack, jioSaavnTrack) {
    if (!playableTrack?.info || !jioSaavnTrack) {
        return playableTrack;
    }

    playableTrack.info = {
        ...playableTrack.info,
        title: jioSaavnTrack.title || playableTrack.info.title,
        author: jioSaavnTrack.artist || playableTrack.info.author,
        identifier: jioSaavnTrack.id || playableTrack.info.identifier,
        uri: jioSaavnTrack.url || playableTrack.info.uri,
        artworkUrl: jioSaavnTrack.artwork || playableTrack.info.artworkUrl,
        length: jioSaavnTrack.durationMs || playableTrack.info.length,
    };

    return playableTrack;
}
