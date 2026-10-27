# Frozen audio and video inputs

`source.m2ts` contains 110,592 bytes of MPEG-2 video and stereo AC-3 audio. The companion `dual-avc.m2ts` contains 92,160 bytes, with two two-second 720×480 H.264 tracks and silent stereo AC-3. Both H.264 tracks show the same solid color. The dual-track fixture exercises stream selection, resizing, packet copy and codec conversion. Distinguishing the two tracks by picture or testing an audible downmix requires different source content. [Input identities](input.json)

The manifest identifies each transport stream, generation command, producer source, license and recorded observation by byte length and SHA-256. The recorded program map and probes document how the native reader saw the streams with and without SSIF. [Dual AVC generation command](original-dual-avc-generation.json)

The MPEG-2 input has 720 by 480 video pixels and stereo AC-3 audio.
`readFrozenAv` verifies the original transport bytes against the manifest.
`prepareFrozenVideo` copies the first video stream and optional first audio
stream of `source.m2ts` into Matroska, VOB or MP4. An optional FFMETADATA input
supplies tags and chapters. The helper stores the complete ffprobe observations
and verifies packet payload hashes, order and timing. Timing comparisons use
the original and copied stream time bases, allowing their actual timestamp
resolution while preserving the shared video reference and audio synchronization.
Container timestamps and bytes have their own current identity.
[Fixture preparation](../../helpers/frozen-av.ts)
