const AUDIUS_API_BASE = 'https://api.audius.co/v1';
const REQUEST_TIMEOUT_MS = 8_000;

function getHeaders() {
    const headers = {
        Accept: 'application/json, audio/*, */*',
        'User-Agent': 'KaXro/1.0 (Discord music bot)',
    };

    // Audius read-only endpoints are public. A free API key is optional and
    // can be added to increase the account's rate limits.
    const apiKey = process.env.AUDIUS_API_KEY?.trim();
    if (apiKey) {
        headers['x-api-key'] = apiKey;
    }

    return headers;
}

async function request(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        headers: {
            ...getHeaders(),
            ...(options.headers || {}),
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    return response;
}

/**
 * Search Audius' public music catalogue and return a playable result.
 * The public read-only API does not require a key.
 */
export async function searchAudiusTrack(query) {
    const normalizedQuery = String(query || '').trim().slice(0, 200);
    if (!normalizedQuery) {
        return null;
    }

    const params = new URLSearchParams({
        query: normalizedQuery,
        limit: '8',
        sort_method: 'relevant',
    });
    const response = await request(`${AUDIUS_API_BASE}/tracks/search?${params}`);

    if (!response.ok) {
        throw new Error(`Audius search failed with HTTP ${response.status}`);
    }

    const payload = await response.json();
    if (!Array.isArray(payload?.data)) {
        return null;
    }

    return payload.data.find((track) => (
        track?.id
        && track?.is_streamable !== false
        && typeof track?.title === 'string'
        && track.title.trim()
    )) || null;
}

/**
 * Resolve Audius' stream endpoint to its CDN URL before handing it to
 * Lavalink's HTTP source manager. This keeps optional API-key headers on
 * the bot side instead of requiring Lavalink to know the key.
 */
export async function getAudiusStreamUrl(trackId) {
    if (!trackId) {
        return null;
    }

    const streamUrl = `${AUDIUS_API_BASE}/tracks/${encodeURIComponent(String(trackId))}/stream`;
    const response = await request(streamUrl, { redirect: 'manual' });

    try {
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            return location ? new URL(location, streamUrl).toString() : null;
        }

        // Some API edge nodes stream the audio response directly rather than
        // returning a redirect. Lavalink can resolve this URL as an HTTP track.
        const contentType = response.headers.get('content-type') || '';
        if (response.ok && (contentType.startsWith('audio/') || contentType.includes('octet-stream'))) {
            return streamUrl;
        }

        return null;
    } finally {
        await response.body?.cancel().catch(() => null);
    }
}

export function applyAudiusMetadata(playableTrack, audiusTrack) {
    if (!playableTrack?.info || !audiusTrack) {
        return playableTrack;
    }

    const permalink = typeof audiusTrack.permalink === 'string'
        ? (audiusTrack.permalink.startsWith('http')
            ? audiusTrack.permalink
            : `https://audius.co${audiusTrack.permalink.startsWith('/') ? '' : '/'}${audiusTrack.permalink}`)
        : null;
    const durationMs = Number(audiusTrack.duration) * 1000;
    const artwork = audiusTrack.artwork?.['480x480']
        || audiusTrack.artwork?.['150x150']
        || audiusTrack.artwork?.['1000x1000']
        || null;

    playableTrack.info = {
        ...playableTrack.info,
        title: audiusTrack.title || playableTrack.info.title,
        author: audiusTrack.user?.name || audiusTrack.user?.handle || playableTrack.info.author,
        identifier: String(audiusTrack.id || playableTrack.info.identifier || ''),
        uri: permalink || playableTrack.info.uri,
        artworkUrl: artwork || playableTrack.info.artworkUrl,
        length: Number.isFinite(durationMs) && durationMs > 0
            ? durationMs
            : playableTrack.info.length,
    };

    return playableTrack;
}
