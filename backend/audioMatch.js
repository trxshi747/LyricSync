// Picks the audio that really is the requested track out of a list of search results.
//
// A wrong video is the worst failure of the AI pipeline: Whisper then happily transcribes some other song,
// a cover or a remix and the lyrics look plausible but are unrelated. So the match must be strict: title,
// artist and duration all have to agree, and "no result" is always better than a doubtful one.

// Versions that are never the original recording, unless the wanted title itself contains the word
const REJECTED_PHRASES = [
  'cover', 'covered by', 'live', 'remix', 'karaoke', 'instrumental', 'reaction', 'reacts', 'slowed',
  'sped up', 'speed up', 'nightcore', '8d', 'mashup', 'reverb', 'acoustic', 'tutorial', 'lesson',
  'bass boosted', 'parody', 'tribute', 'full album', 'playlist', 'compilation', 'type beat', 'lofi',
  'piano version', 'guitar version', 'ukulele', 'drum cover', 'behind the scenes', 'interview', 'trailer'
];

const TITLE_STOPWORDS = new Set(['the', 'a', 'an', 'of', 'and', 'to', 'in', 'on', 'my', 'me', 'you', 'is', 'it']);

// Lowercase, no accents, only letters/digits/spaces (any script). Marks are kept so Arabic/Hindi stay intact.
function normalize(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // Latin accents only; other scripts keep their marks
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

const compact = (text) => normalize(text).replace(/\s+/g, '');

// "Song (feat. X) - Remastered 2011" -> "Song": the part that identifies the song
function titleCore(title) {
  return String(title || '')
    .replace(/[(\[][^)\]]*[)\]]/g, ' ')
    .replace(/\s[-–—]\s.*$/, ' ')
    .replace(/\b(feat|ft|featuring)\b.*$/i, ' ')
    .trim();
}

// "Artist A & Artist B" / "A, B" / "A feat. B" -> ['artist a', 'artist b']
function splitArtists(artist) {
  return String(artist || '')
    .split(/,|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bx\b|\bwith\b/i)
    .map(normalize)
    .filter((a) => a.length >= 2);
}

// Channel name without the YouTube decorations ("Artist - Topic", "ArtistVEVO", "Artist Official")
function cleanChannel(channel) {
  return String(channel || '')
    .replace(/\s*-\s*topic$/i, '')
    .replace(/vevo$/i, '')
    .replace(/\bofficial\b/i, '')
    .trim();
}

const hasPhrase = (normalizedText, phrase) => ` ${normalizedText} `.includes(` ${phrase} `);

function titleMatchRatio(wantedCore, candidateTitle) {
  const wanted = normalize(wantedCore);
  const candidate = normalize(candidateTitle);
  if (!wanted) return 0;
  if (hasPhrase(candidate, wanted)) return 1; // Whole title as a phrase: also covers scripts without spaces

  let tokens = wanted.split(' ');
  const significant = tokens.filter((t) => !TITLE_STOPWORDS.has(t));
  if (significant.length > 0) tokens = significant;
  const candidateTokens = new Set(candidate.split(' '));
  const found = tokens.filter((t) => candidateTokens.has(t)).length;
  return found / tokens.length;
}

function artistMatches(artists, candidate) {
  if (artists.length === 0) return { inTitle: false, inChannel: false };
  const title = compact(candidate.title);
  const channel = compact(cleanChannel(candidate.channel));
  const enough = (a) => a.replace(/\s+/g, '').length >= 3;
  return {
    inTitle: artists.some((a) => enough(a) && title.includes(a.replace(/\s+/g, ''))),
    inChannel: artists.some((a) => {
      const flat = a.replace(/\s+/g, '');
      return enough(a) && channel.length >= 3 && (channel.includes(flat) || flat.includes(channel));
    })
  };
}

// Scores one search result. Returns { accepted, score, reason }.
function scoreCandidate(candidate, wanted) {
  const { trackName, artistName, durationSeconds } = wanted;
  const normalizedTitle = normalize(candidate.title);
  const wantedFull = normalize(trackName);

  const rejectedPhrase = REJECTED_PHRASES.find(
    (phrase) => hasPhrase(normalizedTitle, phrase) && !hasPhrase(wantedFull, phrase)
  );
  if (rejectedPhrase) return { accepted: false, score: 0, reason: `"${rejectedPhrase}" version` };

  if (!candidate.duration) return { accepted: false, score: 0, reason: 'no duration (live/stream)' };

  let durationDiff = 0;
  if (durationSeconds) {
    durationDiff = candidate.duration - durationSeconds;
    if (durationDiff < -10 || durationDiff > 35) {
      return { accepted: false, score: 0, reason: `duration ${candidate.duration}s vs ${Math.round(durationSeconds)}s` };
    }
  }

  const ratio = titleMatchRatio(titleCore(trackName), candidate.title);
  if (ratio < 0.8) return { accepted: false, score: 0, reason: 'title does not match' };

  const artists = splitArtists(artistName);
  const artist = artistMatches(artists, candidate);
  const artistKnown = artists.length > 0 && !/^unknown artist$/i.test(String(artistName || '').trim());
  const artistOk = artist.inTitle || artist.inChannel;
  const exactDuration = !durationSeconds || Math.abs(durationDiff) <= 4;

  // Without the artist anywhere, only an exact duration makes it believable that it is the same song
  if (artistKnown && !artistOk && !exactDuration) {
    return { accepted: false, score: 0, reason: 'artist not found' };
  }

  let score = 40 * ratio;
  if (artist.inChannel) score += 30;
  if (artist.inTitle) score += 10;
  if (artistKnown && !artistOk) score -= 25;
  if (/-\s*topic$/i.test(candidate.channel || '')) score += 25;
  if (/official audio|audio officiel/i.test(candidate.title)) score += 15;
  if (/lyric/i.test(candidate.title)) score += 8;
  if (/official (music )?video|clip officiel/i.test(candidate.title)) score -= 5;

  if (durationSeconds) {
    const diff = Math.abs(durationDiff);
    score += diff <= 2 ? 25 : diff <= 5 ? 15 : diff <= 10 ? 5 : -diff / 2;
  }

  return { accepted: true, score, reason: 'ok' };
}

// Returns the accepted candidates, best first, plus a short log of why the others were dropped
function rankAudioCandidates(candidates, wanted) {
  const accepted = [];
  const rejected = [];
  for (const candidate of candidates) {
    const result = scoreCandidate(candidate, wanted);
    if (result.accepted) accepted.push({ ...candidate, score: result.score });
    else rejected.push(`"${String(candidate.title).slice(0, 50)}" (${result.reason})`);
  }
  accepted.sort((a, b) => b.score - a.score);
  return { accepted, rejected };
}

module.exports = { rankAudioCandidates, scoreCandidate, normalize, titleCore, splitArtists };
