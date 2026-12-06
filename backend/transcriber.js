const { execFile } = require('child_process');
const util = require('util');
const execFilePromise = util.promisify(execFile);
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const FormData = require('form-data');
const { rankAudioCandidates } = require('./audioMatch');

// Audio download limits. The free Render instance has a tiny CPU share and yt-dlp (with the Deno challenge
// solver) can need more than a minute there, so the per-attempt limit must stay generous: too tight and
// every attempt gets killed, which is worse than waiting.
const DOWNLOAD_ATTEMPT_TIMEOUT_MS = 90000;
const DOWNLOAD_TOTAL_BUDGET_MS = 240000;
const STALE_TMP_FILE_MS = 30 * 60 * 1000;

// yt-dlp leaves partial/temporary files (.part, .ytdl, .f251.webm) when it is killed mid-download.
// They must never be mistaken for the finished audio.
const isPartialDownload = (fileName) => /\.(part|ytdl|temp)$|\.f\d+\./.test(fileName);

// Writing system a language is expected to be written in. Languages not listed (Japanese, Chinese...) mix
// several scripts, so no script check is done for them.
const LANGUAGE_SCRIPT = {
  en: 'latin', fr: 'latin', es: 'latin', de: 'latin', it: 'latin', pt: 'latin', nl: 'latin', sv: 'latin',
  da: 'latin', no: 'latin', fi: 'latin', pl: 'latin', cs: 'latin', ro: 'latin', hu: 'latin', tr: 'latin',
  id: 'latin', ms: 'latin', vi: 'latin', ca: 'latin', hr: 'latin', sk: 'latin', tl: 'latin', sw: 'latin',
  ru: 'cyrillic', uk: 'cyrillic', bg: 'cyrillic', sr: 'cyrillic', be: 'cyrillic',
  ar: 'arabic', fa: 'arabic', ur: 'arabic', ko: 'hangul', hi: 'devanagari', he: 'hebrew', el: 'greek', th: 'thai'
};

const SCRIPT_REGEX = {
  latin: /\p{Script=Latin}/gu,
  cyrillic: /\p{Script=Cyrillic}/gu,
  arabic: /\p{Script=Arabic}/gu,
  hangul: /\p{Script=Hangul}/gu,
  devanagari: /\p{Script=Devanagari}/gu,
  hebrew: /\p{Script=Hebrew}/gu,
  greek: /\p{Script=Greek}/gu,
  thai: /\p{Script=Thai}/gu
};

// Share of the letters of a text written in a script (0..1; 0 when the text has no letters)
function scriptShare(text, script) {
  const letters = (text.match(/\p{L}/gu) || []).length;
  if (letters === 0) return 0;
  return (text.match(SCRIPT_REGEX[script]) || []).length / letters;
}

// The script most of the transcript is written in, when it is clear-cut (>= 80% of all letters)
function dominantScript(segments) {
  const all = segments.map((s) => s.text || '').join(' ');
  for (const script of Object.keys(SCRIPT_REGEX)) {
    if (scriptShare(all, script) >= 0.8) return script;
  }
  return null;
}

// Whisper hallucinates on intros, silence and noise. Its own per-segment statistics tell when it was guessing.
function isLowConfidenceSegment(segment) {
  if (typeof segment.no_speech_prob === 'number') {
    if (segment.no_speech_prob > 0.8) return true;
    if (segment.no_speech_prob > 0.6 && typeof segment.avg_logprob === 'number' && segment.avg_logprob < -1.0) return true;
  }
  if (typeof segment.compression_ratio === 'number' && segment.compression_ratio > 2.4) return true; // Repetition loop
  if (typeof segment.avg_logprob === 'number' && segment.avg_logprob < -1.6) return true; // Pure guesswork
  return false;
}

// Helper to convert Whisper verbose_json segments to LRC format.
// `language` is the ISO code the song is sung in (when known): segments in a different writing system
// (e.g. a Russian line inside an English song) are hallucinations and are dropped.
function verboseJsonToLrc(segments, language = null) {
  let lrcContent = '';

  if (!segments || !Array.isArray(segments)) return lrcContent;

  const expectedScript = LANGUAGE_SCRIPT[language] || dominantScript(segments);

  for (const segment of segments) {
    if (isLowConfidenceSegment(segment)) continue;
    if (expectedScript) {
      const segmentText = segment.text || '';
      const letters = (segmentText.match(/\p{L}/gu) || []).length;
      if (letters >= 3 && scriptShare(segmentText, expectedScript) < 0.5) continue;
    }

    const startSecs = segment.start; // e.g., 14.52
    const minutes = Math.floor(startSecs / 60);
    const seconds = (startSecs % 60).toFixed(2).padStart(5, '0'); // e.g., '04.52'
    const text = segment.text || '';
    const lrcTime = `[${minutes.toString().padStart(2, '0')}:${seconds}]`;

    const hasMusicEmojis = /[🎵♪🎶]/.test(text);
    let cleanText = text.replace(/[🎵♪🎶]/g, '').trim();
    const textLower = cleanText.toLowerCase();

    // Filter out common Whisper AI hallucinations during silent/instrumental sections
    const badKeywords = [
      "subtitles", "субтитры", "dimatorzok", "amara.org", "thanks for watching",
      "subscribe to", "tanscrit", "transcrit", "transcriber", "sous-titre",
      "altyazı", "çizgi film", "ترجمة", "captioned", "provided to youtube",
      "자막" // Korean for subtitle
    ];

    let isHallucination = badKeywords.some(keyword => textLower.includes(keyword));

    if (textLower === "thank you" || textLower === "thank you." || textLower === "thank you..." ||
        textLower === "you" || textLower === "you." || textLower === "music." || textLower === "music") {
      isHallucination = true;
    }

    if (isHallucination) {
      // skip completely
    } else if (cleanText === '' && hasMusicEmojis) {
      // Whisper outputted only musical notes, meaning it's an instrumental break
      lrcContent += `${lrcTime} [INSTRUMENTAL]\n`;
    } else if (cleanText) {
      lrcContent += `${lrcTime} ${cleanText}\n`;
    }
  }
  return lrcContent;
}

// Asks a Groq model in which language the song is sung. Whisper alone guesses from the first 30 seconds
// (an intro in another language, or silence, makes it lock on the wrong one and invent lyrics), so giving it
// the language is the biggest precision gain. Returns an ISO-639-1 code, or null when unsure.
const LANGUAGE_DETECTION_MODEL = 'openai/gpt-oss-120b';

async function detectLanguage(trackName, artistName, promptText = null) {
  if (!isTranscriptionConfigured()) return null;
  try {
    let content = `Song: "${trackName}" by ${artistName}`;
    if (promptText) {
      content += `
Lyrics snippet:
${promptText.substring(0, 500)}`;
    }

    const response = await axios.post('https://api.groq.com/openai/v1/chat/completions', {
      model: LANGUAGE_DETECTION_MODEL,
      messages: [
        {
          role: 'system',
          content: "You identify the language a song is SUNG in. Use your knowledge of the song and the artist; if the artist is known for a language or the title is in one, use that. If the lyrics provided are an English translation of a foreign song, answer the ORIGINAL language. Answer with ONLY the 2-letter ISO-639-1 code (en, fr, es, de, ru, ar, ja, ko...). If you are not reasonably sure, answer 'auto'."
        },
        { role: 'user', content }
      ],
      reasoning_effort: 'low', // Reasoning tokens count toward max_tokens: keep both small and fast
      max_tokens: 512,
      temperature: 0
    }, {
      headers: {
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });

    const code = String(response.data.choices[0].message.content || '').trim().toLowerCase().replace(/[^a-z]/g, '');
    return /^[a-z]{2}$/.test(code) ? code : null;
  } catch (e) {
    console.warn('Language detection failed:', e.response?.data?.error?.message || e.message);
    return null;
  }
}

// YouTube changes its protections every few weeks: an outdated yt-dlp finds the video but gets 403 / "format not
// available" on the download. Docker caches the build layer that installs it, so the deployed version silently
// goes stale. Updating it in the background at every start keeps downloads working without a rebuild.
async function updateYtDlp() {
  if (process.platform === 'win32') return; // Local Windows binary is updated manually (yt-dlp -U)
  try {
    await execFilePromise('pip3', ['install', '--break-system-packages', '-q', '-U', 'yt-dlp'], { timeout: 120000 });
    const { stdout } = await execFilePromise('yt-dlp', ['--version']);
    console.log(`yt-dlp version: ${stdout.trim()}`);
  } catch (e) {
    console.warn('yt-dlp update failed (keeping the installed version):', String(e.message).split('\n')[0]);
  }
}

function isTranscriptionConfigured() {
  return Boolean(process.env.GROQ_API_KEY) && process.env.GROQ_API_KEY !== 'your_groq_api_key';
}

// Prepares .tmp and removes leftovers from crashed jobs. Only old files are removed so a
// download that is running for another track is never deleted.
function prepareTmpDir() {
  const tmpDir = path.join(__dirname, '..', '.tmp');
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
    return tmpDir;
  }

  for (const file of fs.readdirSync(tmpDir)) {
    const filePath = path.join(tmpDir, file);
    try {
      if (Date.now() - fs.statSync(filePath).mtimeMs > STALE_TMP_FILE_MS) {
        fs.unlinkSync(filePath);
      }
    } catch (e) {
      // Ignore if file is locked
    }
  }
  return tmpDir;
}

// Finds the audio of a track and downloads it with yt-dlp; returns the local file path.
// Two steps: (1) a cheap flat search that only lists candidates (title, channel, duration), from which
// audioMatch picks the one that really is this track; (2) download of that exact video. Trusting the first
// search hit (as before) is how covers, remixes and unrelated videos got transcribed.
// Slow part of the pipeline, so it is separate and can start while lyrics sources are still being queried.
async function downloadAudio({ trackName, artistName, durationSeconds }) {
  console.log(`Searching audio for: ${trackName} - ${artistName} (${durationSeconds}s)`);

  const timestamp = Date.now();
  const tmpDir = prepareTmpDir();
  const ytdlpPath = process.platform === 'win32' ? path.join(__dirname, 'yt-dlp.exe') : 'yt-dlp';
  const outputTemplate = path.join(tmpDir, `audio_${timestamp}.%(ext)s`);
  const wanted = { trackName, artistName, durationSeconds };

  let extraArgs = [];
  const localCookiePath = path.join(__dirname, 'youtube_cookies.txt');
  const renderSecretPath = '/etc/secrets/youtube_cookies.txt';
  let usableCookiePath = null;

  if (fs.existsSync(renderSecretPath)) {
    usableCookiePath = path.join(tmpDir, `youtube_cookies_${timestamp}.txt`);
    fs.copyFileSync(renderSecretPath, usableCookiePath);
  } else if (fs.existsSync(localCookiePath)) {
    usableCookiePath = path.join(tmpDir, `youtube_cookies_${timestamp}.txt`);
    fs.copyFileSync(localCookiePath, usableCookiePath);
  } else if (process.env.YOUTUBE_COOKIES) {
    usableCookiePath = path.join(tmpDir, `youtube_cookies_${timestamp}.txt`);
    fs.writeFileSync(usableCookiePath, process.env.YOUTUBE_COOKIES);
  }
  if (usableCookiePath) extraArgs.push('--cookies', usableCookiePath);

  const deadline = Date.now() + DOWNLOAD_TOTAL_BUDGET_MS;
  const attemptErrors = []; // Why each attempt failed, surfaced in the job error to make failures diagnosable
  const rejectedLog = [];
  const tried = new Set();
  let actualFilePath = null;

  // Lists the results of one search without downloading anything
  const searchCandidates = async (searchSpec) => {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 5000) return [];
    try {
      const { stdout } = await execFilePromise(ytdlpPath, [
        '--flat-playlist', '-J', '--no-warnings', ...extraArgs, searchSpec
      ], { timeout: Math.min(45000, remainingMs), maxBuffer: 20 * 1024 * 1024 });
      const entries = JSON.parse(stdout).entries || [];
      return entries
        .map((e) => ({
          id: e.id,
          title: e.title || '',
          channel: e.channel || e.uploader || '',
          duration: e.duration,
          url: e.webpage_url || (e.ie_key === 'Youtube' || /^[\w-]{11}$/.test(e.id || '') ? `https://www.youtube.com/watch?v=${e.id}` : e.url)
        }))
        .filter((c) => c.url);
    } catch (err) {
      attemptErrors.push(`${searchSpec}: ${err.killed ? 'search timed out' : lastLine(err.stderr || err.message)}`);
      return [];
    }
  };

  // Downloads one chosen video; returns the file path or null
  const downloadCandidate = async (candidate) => {
    console.log(`Downloading "${candidate.title}" (${candidate.channel}, ${candidate.duration}s)`);

    // YouTube sometimes serves no audio format to the default client (expired cookies, missing proof-of-origin
    // token: "Requested format is not available" / 403). The android_vr client needs neither, so it is the fallback.
    const isYoutube = /youtube.com|youtu.be/.test(candidate.url);
    const strategies = [{ name: 'default', args: extraArgs }];
    if (isYoutube) strategies.push({ name: 'android_vr', args: ['--extractor-args', 'youtube:player_client=android_vr'] });

    for (const strategy of strategies) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < 5000) return null;
      const attemptTimeoutMs = Math.min(DOWNLOAD_ATTEMPT_TIMEOUT_MS, remainingMs);
      try {
        const { stdout, stderr } = await execFilePromise(ytdlpPath, [
          '-f', 'ba[ext=m4a]/ba/b',
          '--max-filesize', '24M',
          '--no-playlist',
          '--remote-components', 'ejs:github',
          ...strategy.args,
          '-o', outputTemplate,
          candidate.url
        ], { timeout: attemptTimeoutMs });
        if (stderr) console.log('yt-dlp stderr:', stderr);

        const file = fs.readdirSync(tmpDir).find((f) => f.startsWith(`audio_${timestamp}.`) && !isPartialDownload(f));
        if (file) return path.join(tmpDir, file);
        attemptErrors.push(`${candidate.url} [${strategy.name}]: no audio produced (${lastLine(`${stdout}
${stderr}`)})`);
      } catch (err) {
        console.error(`yt-dlp failed for ${candidate.url} [${strategy.name}]:`, err.message || err);
        attemptErrors.push(`${candidate.url} [${strategy.name}]: ${err.killed ? `timed out after ${Math.round(attemptTimeoutMs / 1000)}s` : lastLine(err.stderr || err.message)}`);
        removeAttemptFiles(tmpDir, timestamp); // A killed attempt leaves partial files behind
      }
    }
    return null;
  };

  // From most to least precise. Stops at the first search that contains an acceptable video.
  const searches = [
    `ytsearch8:${artistName} ${trackName}`,
    `ytsearch8:${trackName} ${artistName} official audio`,
    `scsearch5:${artistName} ${trackName}`
  ];

  try {
    for (const searchSpec of searches) {
      const candidates = (await searchCandidates(searchSpec)).filter((c) => !tried.has(c.url));
      const { accepted, rejected } = rankAudioCandidates(candidates, wanted);
      if (rejected.length) rejectedLog.push(`${searchSpec.split(':')[0]}: rejected ${rejected.slice(0, 3).join(', ')}`);

      for (const candidate of accepted.slice(0, 2)) { // Best match, then the runner-up if its download fails
        tried.add(candidate.url);
        actualFilePath = await downloadCandidate(candidate);
        if (actualFilePath) break;
      }
      if (actualFilePath) break;
    }
  } finally {
    // The cookies copy is only needed while yt-dlp runs
    if (usableCookiePath) {
      try { fs.unlinkSync(usableCookiePath); } catch (e) { }
    }
  }

  if (!actualFilePath) {
    const details = [...attemptErrors, ...rejectedLog].join(' | ').slice(0, 700);
    throw new Error(`No matching audio found for "${trackName}" by ${artistName}.${details ? ` Details: ${details}` : ''}`);
  }
  return actualFilePath;
}

// Deletes everything a failed download attempt left in .tmp for this job
function removeAttemptFiles(tmpDir, timestamp) {
  try {
    for (const file of fs.readdirSync(tmpDir)) {
      if (file.startsWith(`audio_${timestamp}.`)) {
        try { fs.unlinkSync(path.join(tmpDir, file)); } catch (e) { }
      }
    }
  } catch (e) { }
}

// Last non-empty line of a yt-dlp output, shortened: usually the actual ERROR message
function lastLine(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const errorLine = [...lines].reverse().find((l) => l.startsWith('ERROR')) || lines[lines.length - 1] || 'no output';
  return errorLine.slice(0, 160);
}

// Transcribes a downloaded audio file with Whisper and returns the LRC text. Deletes the file when done.
// `language` (ISO code) pins Whisper to the song's language; `promptText` (Genius lyrics) guides its vocabulary.
async function transcribeAudioFile(actualFilePath, { language = null, promptText = null } = {}) {
  try {
    const audioSize = fs.statSync(actualFilePath).size;
    if (audioSize < 10 * 1024) {
      throw new Error(`Downloaded audio is too small to be valid (${audioSize} bytes), likely an incomplete download`);
    }
    console.log(`Uploading audio (${audioSize} bytes) to Groq Whisper API${language ? ` (language: ${language})` : ''}...`);

    const formData = new FormData();
    formData.append('file', fs.createReadStream(actualFilePath));
    formData.append('model', 'whisper-large-v3');
    formData.append('response_format', 'verbose_json');
    formData.append('temperature', '0'); // Deterministic decoding: fewer invented lines

    if (language) {
      formData.append('language', language);
    }
    // Whisper accepts up to 244 tokens (~800 characters) as a prompt to guide its vocabulary and alignment.
    // IMPORTANT: Do NOT use conversational instructions here, and no title/artist: Whisper was hallucinating them during silent sections.
    if (promptText) {
      formData.append('prompt', promptText.substring(0, 800));
      console.log('Attached transcription prompt from Genius to force precise alignment.');
    }

    let response;
    try {
      response = await axios.post('https://api.groq.com/openai/v1/audio/transcriptions', formData, {
        headers: {
          'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
          ...formData.getHeaders()
        },
        maxBodyLength: Infinity,
        maxContentLength: Infinity
      });
    } catch (err) {
      // Keep Groq's own explanation (and the file size) so the job error says what was actually wrong
      const status = err.response?.status;
      const detail = err.response?.data?.error?.message || err.message;
      throw new Error(`Whisper request failed${status ? ` (${status})` : ''}: ${detail} [audio ${audioSize} bytes${promptText ? ', with prompt' : ''}]`);
    }

    const segments = response.data.segments || [];
    const lrc = verboseJsonToLrc(segments, language);
    console.log(`Whisper returned ${segments.length} segments (detected "${response.data.language}"), kept ${lrc.split('\n').filter(Boolean).length}`);
    return lrc;
  } finally {
    // Always cleanup the audio file, even when transcription failed
    try {
      if (actualFilePath && fs.existsSync(actualFilePath)) fs.unlinkSync(actualFilePath);
    } catch (e) { }
  }
}

// Download + transcribe in one call (kept for scripts and tests). Returns null on any failure.
async function getTranscribedLyrics(trackName, artistName, durationSeconds, promptText = null) {
  if (!isTranscriptionConfigured()) {
    console.warn('Groq API key missing or invalid. Cannot transcribe.');
    return null;
  }

  try {
    const [audioPath, language] = await Promise.all([
      downloadAudio({ trackName, artistName, durationSeconds }),
      detectLanguage(trackName, artistName, promptText)
    ]);
    return await transcribeAudioFile(audioPath, { language, promptText });
  } catch (error) {
    console.error('Error in getTranscribedLyrics:', error.response?.data || error);
    return null;
  }
}

module.exports = {
  getTranscribedLyrics,
  downloadAudio,
  detectLanguage,
  updateYtDlp,
  transcribeAudioFile,
  verboseJsonToLrc,
  isTranscriptionConfigured
};
