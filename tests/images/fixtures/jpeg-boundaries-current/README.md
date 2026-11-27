# JPEG decoder boundaries

The inputs cover grayscale, CMYK, YCCK, mismatched and malformed ICC profiles, truncated scans, missing EOI and damaged SOI markers. The source manifest identifies the libjpeg-turbo and skcms archives, the neutral pixel producer and each input by its SHA-256 digest. Four filename aliases exercise codec selection from the actual image header. [Asset sources](asset-sources.json) · [Filename aliases](alias-source.json)

Fourteen additional JPEGs exercise the boundary between adjacent decoder scale factors. For each integer n from 2 through 8, the two image widths are the floor and ceiling of 2048/(2n−1), and the height is floor(width × 193/257). The manifest binds the encoder sources, build recipe, licenses and image bytes used in the comparison. [Scale inputs](scale-source/input-declaration.json) · [Source identities](scale-source/asset-sources.json)

Two independent executions of the designated Jellyfin ImageProcessor measure the dimensions, complete BlurHash and failures for 31 inputs and 14 cached-dimension controls. Cached dimensions select the BlurHash component count. The image header governs decoding and resizing.

The capture also records all 76 internal decode requests, RGBA values, hashes, per-channel differences and stream cleanup. Public comparison uses the image dimensions, BlurHash and failure outcome observed on the same host. [Capture](capture.mts)
