const { getTranscribedLyrics } = require('./transcriber');
const dotenv = require('dotenv');
dotenv.config({ path: '../.env' });

(async () => {
  console.log("Testing transcription...");
  const result = await getTranscribedLyrics('The Spaces In Between', 'Three or Die', 192);
  console.log("Result:", result);
})();
