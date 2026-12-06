# Mediabunny

`mediabunny-audio.js` bundles the audio input APIs from Mediabunny 1.66.5 by Vanilagy. The library uses the Mozilla Public License 2.0, reproduced in `mediabunny.LICENSE`. Its unmodified TypeScript source ships in the `src` directory of [the upstream npm archive](https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.5.tgz).

To rebuild, install `mediabunny@1.66.5` and `esbuild@0.28.2` in a temporary directory and save the following entry as `audio-input.js` there.

```js
export { BlobSource, Input, AudioSampleSink, MP4, QTFF, WEBM, MATROSKA, OGG } from "mediabunny";
```

```sh
npx esbuild audio-input.js --bundle --platform=browser --format=esm --minify --target=chrome120 --legal-comments=inline --outfile=mediabunny-audio.js
```
